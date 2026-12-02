/**
 * ============================================================================
 * SALES DASHBOARD — PRODUCTION LIVE DATA API (Google Apps Script)
 * ============================================================================
 * Instructions:
 * 1. Open your Google Sheet: https://docs.google.com/spreadsheets/d/1cwcPGApGD591-snDSS5QOUnUDjMDnwzFQ2ze7tjEzVk
 * 2. In the menu, click: Extensions > Apps Script
 * 3. Delete any existing code in Code.gs and paste this ENTIRE file.
 * 4. In the top toolbar, select "testSheetData" and click "▶ Run".
 *    Verify in the Execution log that Total Amount Col Index = 11 and Row 1 is £449!
 * 5. Click "Deploy" > "Manage deployments"
 *    - Click the Pencil icon (Edit) next to your active Web App
 *    - Under "Version", select "New version"
 *    - Click "Deploy"
 * ============================================================================
 */

// OPTIONAL: Set a secret token to protect your data from public scraping.
// If set, requests must include ?token=YOUR_TOKEN (e.g. ?token=ukpda_secure_2026)
// Leave empty ("") to disable token verification.
var SECURITY_TOKEN = ""; 

// Cache duration in seconds (0 = disabled, always fetch live data from Google Sheet)
var CACHE_TTL_SECONDS = 0;

// Helper: Clean currency and numeric strings (handles "£1,200", " 150 ", etc.)
function parseAmount(val) {
  if (typeof val === "number") return val;
  if (!val) return 0;
  var clean = String(val).replace(/[^0-9.-]/g, "");
  return Number(clean) || 0;
}

// Helper: Find column index by matchers
function findCol(header, matchers) {
  for (var c = 0; c < header.length; c++) {
    for (var m = 0; m < matchers.length; m++) {
      if (header[c] === matchers[m]) return c;
    }
  }
  for (var c2 = 0; c2 < header.length; c2++) {
    for (var m2 = 0; m2 < matchers.length; m2++) {
      if (header[c2].indexOf(matchers[m2]) !== -1) return c2;
    }
  }
  return -1;
}

// Strict DD/MM/YYYY Date Normalizer (respects tab month for Google Sheet Date objects)
function parseRowDate(dateVal, knownMonthIdx, knownYear) {
  if (!dateVal) return "";

  // Case 1: Date object parsed by Google Sheets (in MM/DD/YYYY sheet locale)
  if (Object.prototype.toString.call(dateVal) === "[object Date]") {
    var d = dateVal.getDate();
    var m = dateVal.getMonth() + 1; // 1-indexed
    var y = dateVal.getFullYear();

    var finalYear = (y >= 2000) ? y : knownYear;
    var tabMonth = knownMonthIdx + 1;
    var finalDay, finalMonth;

    if (m === tabMonth) {
      // Date object's month already matches the tab's month (e.g. Jan-2026 tab, 12 Jan 2026)
      finalDay = d;
      finalMonth = m;
    } else if (d === tabMonth && m <= 31) {
      // MM/DD/YYYY sheet swapped Day & Month (e.g. "01/12/2026" on Dec-2026 tab -> Jan 12)
      finalDay = m;
      finalMonth = d;
    } else if (d <= 12) {
      // Strict DD/MM/YYYY for ambiguous Date objects
      finalDay = m;
      finalMonth = d;
    } else {
      finalDay = d;
      finalMonth = m;
    }

    return finalYear + "-" + String(finalMonth).padStart(2, "0") + "-" + String(finalDay).padStart(2, "0");
  }

  // Case 2: String representation — strictly DD/MM/YYYY (or DD/MM/YY)
  var str = String(dateVal).trim();
  if (!str) return "";

  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

  var parts = str.split(/[\/\-\.]/);
  if (parts.length === 3) {
    var p0 = parseInt(parts[0], 10);
    var p1 = parseInt(parts[1], 10);
    var p2 = parseInt(parts[2], 10);
    if (isNaN(p0) || isNaN(p1) || isNaN(p2)) return "";

    if (parts[0].length === 4) {
      if (p1 < 1 || p1 > 12 || p2 < 1 || p2 > 31) return "";
      return p0 + "-" + String(p1).padStart(2, "0") + "-" + String(p2).padStart(2, "0");
    }

    if (p1 < 1 || p1 > 12 || p0 < 1 || p0 > 31) return "";
    var yr = (p2 >= 2000) ? p2 : (p2 < 100 ? 2000 + p2 : knownYear);
    // Strict DD/MM/YYYY: parts[0] = Day, parts[1] = Month
    return yr + "-" + String(p1).padStart(2, "0") + "-" + String(p0).padStart(2, "0");
  }

  // Only treat pure numeric day values (1..31) as day of tab's month; ignore text like "FB sales." or "g"
  if (/^\d{1,2}$/.test(str)) {
    var dayNum = parseInt(str, 10);
    if (dayNum >= 1 && dayNum <= 31) {
      return knownYear + "-" + String(knownMonthIdx + 1).padStart(2, "0") + "-" + String(dayNum).padStart(2, "0");
    }
  }

  return "";
}

function doGet(e) {
  try {
    // 1. Security token verification (if configured)
    if (SECURITY_TOKEN !== "") {
      var reqToken = (e && e.parameter && e.parameter.token) || "";
      if (reqToken !== SECURITY_TOKEN) {
        return createResponse({ error: "Unauthorized: Invalid or missing token" }, 401, e);
      }
    }

    // 2. Live fresh data by default (unless explicit positive cache TTL configured)
    var isNoCache = !e || !e.parameter || e.parameter.nocache === "1" || e.parameter.nocache === "true" || e.parameter.t || e.parameter._t;
    var cache = CacheService.getScriptCache();
    var cacheKey = "SALES_DASHBOARD_PAYLOAD_LIVE";

    if (!isNoCache && CACHE_TTL_SECONDS > 0) {
      var cachedJson = getChunkedCache(cache, cacheKey);
      if (cachedJson) {
        return createRawResponse(cachedJson, e);
      }
    }

    // 3. Parse Google Sheet tabs
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheets = ss.getSheets();

    // Matches tab names like "Jul-2026", "Aug-2026", "Aug-24", "Aug 2026", "August-2026", "Nov-2026"
    var monthPattern = /^([A-Za-z]+)(?:[\s\-_]*(\d{2,4}))?$/;
    var monthOrder = {
      jan:0, january:0, feb:1, february:1, mar:2, march:2, apr:3, april:3,
      may:4, jun:5, june:5, jul:6, july:6, aug:7, august:7,
      sep:8, sept:8, september:8, oct:9, october:9, nov:10, november:10, dec:11, december:11
    };

    // Cutoff: Include all operational data from 2024 onwards
    var startCutoff = new Date(2024, 0, 1);

    var allRows = [];
    var cpdRows = [];
    var phlebRows = [];
    var srCounter = 1;

    // Process all matching tabs
    sheets.forEach(function (sheet) {
      var tabName = sheet.getName().trim();
      var match = tabName.match(monthPattern);
      if (!match) return;

      var monKey = match[1].toLowerCase();
      var year = match[2] ? parseInt(match[2], 10) : 2026;
      if (year < 100) year += 2000;
      if (!(monKey in monthOrder)) return;

      var tabMonthIdx = monthOrder[monKey];
      var tabDate = new Date(year, tabMonthIdx, 1);
      if (tabDate < startCutoff) return;

      var data = sheet.getDataRange().getValues();
      if (!data || data.length < 2) return;

      // Full header without any slice cutoff (handles spaces, newlines, lowercase)
      var fullHeader = data[0].map(function (h) { 
        return String(h || "").replace(/\s+/g, " ").trim().toLowerCase(); 
      });

      // Side tables
      var cpdSalesIdx = -1;
      for (var ci = 0; ci < fullHeader.length; ci++) {
        if (fullHeader[ci].indexOf("cpd sales") !== -1) { cpdSalesIdx = ci; break; }
      }

      var phlebSalesIdx = -1;
      for (var pi = 0; pi < fullHeader.length; pi++) {
        if (fullHeader[pi].indexOf("phlebotomy sales") !== -1 || fullHeader[pi].indexOf("phelebotomy sales") !== -1) {
          phlebSalesIdx = pi; break;
        }
      }

      // Column L: Total Amount / Total Course Fee
      var totalAmountCol = findCol(fullHeader, [
        "total amount", "total course fee", "total fee", "course fee", "total payable", "total amount payable", "full course fee"
      ]);

      // Column K: Initial Amount / Initial Deposit
      var depositCol = findCol(fullHeader, [
        "initial amount", "initial deposit", "initial deposit paid", "deposit paid", "deposit", "amount paid", "initial fee"
      ]);
      if (depositCol === -1) {
        for (var mc = 0; mc < fullHeader.length; mc++) {
          if (mc === totalAmountCol) continue;
          if (fullHeader[mc] === "amount" || (fullHeader[mc].indexOf("amount") !== -1 && fullHeader[mc].indexOf("total") === -1)) {
            depositCol = mc;
            break;
          }
        }
      }

      // Main Sales Table Columns
      var col = {
        date:        findCol(fullHeader, ["date"]),
        order:       findCol(fullHeader, ["order no", "order"]),
        name:        findCol(fullHeader, ["name"]),
        phone:       findCol(fullHeader, ["phone"]),
        lead:        findCol(fullHeader, ["lead/inquiries", "lead"]),
        agent:       findCol(fullHeader, ["agent name", "agent"]),
        course:      findCol(fullHeader, ["course name", "course"]),
        type:        findCol(fullHeader, ["full fee/ installments", "full fee/installments", "full fee", "installments", "type"]),
        college:     findCol(fullHeader, ["college name", "college"]),
        amount:      depositCol,
        totalAmount: totalAmountCol
      };

      for (var i = 1; i < data.length; i++) {
        var row = data[i];
        var rawDate = col.date >= 0 ? row[col.date] : "";
        var orderStr = col.order >= 0 ? String(row[col.order] || "").trim() : "";
        var nameStr = col.name >= 0 ? String(row[col.name] || "").trim() : "";
        if (!rawDate && !orderStr && !nameStr) continue;

        var dateStr = parseRowDate(rawDate, tabMonthIdx, year);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
        var phoneStr = col.phone >= 0 ? String(row[col.phone] || "").trim() : "";
        var courseStr = col.course >= 0 ? String(row[col.course] || "").trim() : "";
        var collegeStr = col.college >= 0 ? String(row[col.college] || "").trim() : "";
        var typeVal = col.type >= 0 ? String(row[col.type] || "").trim() : "";
        
        var amt = col.amount >= 0 ? parseAmount(row[col.amount]) : 0;
        var totalAmt = col.totalAmount >= 0 ? parseAmount(row[col.totalAmount]) : 0;
        // Remaining Amount = Total Amount - Initial Deposit
        var remAmt = totalAmt > amt ? (totalAmt - amt) : 0;
        
        var leadVal = col.lead >= 0 ? String(row[col.lead] || "").trim() : "";
        var agentVal = col.agent >= 0 ? String(row[col.agent] || "").trim() : "";

        if (!courseStr) {
          courseStr = "Qualification (General)";
        }
        if (!agentVal && (leadVal.toLowerCase() === "direct sales" || !leadVal)) {
          agentVal = "Direct Sale";
        }
        if (!leadVal) {
          leadVal = "Direct Sales";
        }

        allRows.push({
          sr: srCounter++,
          date: dateStr,
          order: orderStr,
          name: nameStr,
          phone: phoneStr,
          lead: leadVal,
          agent: agentVal,
          course: courseStr,
          college: collegeStr || "Unknown",
          type: typeVal,
          fp: /full/i.test(typeVal),
          amount: amt,
          initialDeposit: amt,
          totalAmount: totalAmt,
          remainingAmount: remAmt
        });
      }

      // CPD Side Table
      if (cpdSalesIdx >= 0) {
        var cpdDateIdx = cpdSalesIdx - 1;
        var cpdCollegeIdx = cpdSalesIdx + 1;
        var seenCpdInTab = {};
        for (var r1 = 1; r1 < data.length; r1++) {
          var row1 = data[r1];
          var cpdDateVal = row1[cpdDateIdx];
          var cpdCount = row1[cpdSalesIdx];
          var cpdCollege = row1[cpdCollegeIdx];
          if (!cpdDateVal && (cpdCount === "" || cpdCount === null || cpdCount === undefined)) continue;
          var cpdDateStr = parseRowDate(cpdDateVal, tabMonthIdx, year);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(cpdDateStr)) continue;
          var cpdCollegeStr = String(cpdCollege || "").trim();
          var cpdKey = cpdDateStr + "|" + cpdCollegeStr;
          if (seenCpdInTab[cpdKey]) continue;
          seenCpdInTab[cpdKey] = true;

          cpdRows.push({
            date: cpdDateStr,
            college: cpdCollegeStr,
            count: Number(cpdCount) || 0
          });
        }
      }

      // Phlebotomy Side Table
      if (phlebSalesIdx >= 0) {
        var phlebOrderIdx = phlebSalesIdx - 1;
        var phlebDateIdx = phlebSalesIdx - 2;
        for (var r2 = 1; r2 < data.length; r2++) {
          var row2 = data[r2];
          var pDateVal = row2[phlebDateIdx];
          var pText = String(row2[phlebSalesIdx] || "");
          var pOrderText = String(row2[phlebOrderIdx] || "");
          if (!pDateVal && !pText.trim()) continue;

          var p1Match = pText.match(/p\s*1\s*(\d+)/i);
          var p2Match = pText.match(/p\s*2\s*(\d+)/i);
          var p1 = p1Match ? parseInt(p1Match[1], 10) : 0;
          var p2 = p2Match ? parseInt(p2Match[1], 10) : 0;
          var note = pText.replace(/p\s*1\s*\d+/i, "").replace(/p\s*2\s*\d+/i, "").replace(/[()]/g, "").trim();

          var pDateStr = parseRowDate(pDateVal, tabMonthIdx, year);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(pDateStr)) continue;

          phlebRows.push({
            date: pDateStr,
            p1: p1,
            p2: p2,
            orders: pOrderText.split(/\s+/).filter(Boolean),
            notes: note ? [note] : [],
            total: p1 + p2,
            revenue: 0
          });
        }
      }
    });

    var payload = {
      status: "success",
      generated_at: new Date().toISOString(),
      counts: { sales: allRows.length, cpd: cpdRows.length, phleb: phlebRows.length },
      sales: allRows,
      cpd: cpdRows,
      phleb: phlebRows
    };

    var jsonStr = JSON.stringify(payload);

    // Save to CacheService
    putChunkedCache(cache, cacheKey, jsonStr, CACHE_TTL_SECONDS);

    return createRawResponse(jsonStr, e);

  } catch (error) {
    return createResponse({ status: "error", message: error.toString() }, 500, e);
  }
}

// Helpers for Chunked CacheService (>100KB support)
function putChunkedCache(cache, key, value, ttlSeconds) {
  try {
    var chunkSize = 90000;
    var numChunks = Math.ceil(value.length / chunkSize);
    cache.put(key + "_count", String(numChunks), ttlSeconds);
    for (var i = 0; i < numChunks; i++) {
      cache.put(key + "_" + i, value.substring(i * chunkSize, (i + 1) * chunkSize), ttlSeconds);
    }
  } catch (err) {}
}

function getChunkedCache(cache, key) {
  try {
    var countStr = cache.get(key + "_count");
    if (!countStr) return null;
    var count = parseInt(countStr, 10);
    var chunks = [];
    for (var i = 0; i < count; i++) {
      var chunk = cache.get(key + "_" + i);
      if (chunk === null) return null;
      chunks.push(chunk);
    }
    return chunks.join("");
  } catch (err) {
    return null;
  }
}

// Format JSON / JSONP response
function createRawResponse(jsonString, e) {
  var callback = e && e.parameter && e.parameter.callback;
  if (callback) {
    return ContentService
      .createTextOutput(callback + "(" + jsonString + ");")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(jsonString)
    .setMimeType(ContentService.MimeType.JSON);
}

function createResponse(data, statusCode, e) {
  return createRawResponse(JSON.stringify(data), e);
}

// ============================================================================
// TEST FUNCTION — RUN THIS INSIDE APPS SCRIPT TO VERIFY COLUMNS IMMEDIATELY
// ============================================================================
function testSheetData() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName("Nov-2026") || ss.getSheets()[0];
  var data = sheet.getDataRange().getValues();
  var fullHeader = data[0].map(function (h) { 
    return String(h || "").replace(/\s+/g, " ").trim().toLowerCase(); 
  });
  Logger.log("Sheet name: " + sheet.getName());
  Logger.log("Headers: " + JSON.stringify(fullHeader));
  
  var totalAmountCol = findCol(fullHeader, [
    "total amount", "total course fee", "total fee", "course fee", "total payable", "total amount payable", "full course fee"
  ]);
  var depositCol = findCol(fullHeader, [
    "initial amount", "initial deposit", "initial deposit paid", "deposit paid", "deposit", "amount paid", "initial fee"
  ]);
  
  Logger.log("Total Amount Col Index: " + totalAmountCol + " (Header: " + (totalAmountCol >= 0 ? fullHeader[totalAmountCol] : "NOT FOUND") + ")");
  Logger.log("Initial Deposit Col Index: " + depositCol + " (Header: " + (depositCol >= 0 ? fullHeader[depositCol] : "NOT FOUND") + ")");
  if (data.length > 1) {
    var amt = depositCol >= 0 ? parseAmount(data[1][depositCol]) : 0;
    var tot = totalAmountCol >= 0 ? parseAmount(data[1][totalAmountCol]) : 0;
    Logger.log("Row 1 Check: Initial Deposit = £" + amt + ", Total Course Fee = £" + tot + ", Remaining = £" + (tot - amt));
  }
}
