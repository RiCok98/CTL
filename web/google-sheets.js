"use strict";

(() => {
  const byId = id => document.getElementById(id);
  const configKey = "ctl-google-sheet-config";
  const tabNames = ["교수파트", "학습파트", "원격파트"];
  const indicatorTab = "성과지표";
  const labels = ["교원파트", "학습파트", "원격파트"];
  const quoteTab = name => "'" + name.replaceAll("'", "''") + "'";
  let bookId, token, active;
  let records = [];
  let writeSheetIds = new Map();
  let busy = false;
  let loading = false;
  let gis;

  function message(id, value) {
    byId(id).textContent = value;
  }

  function sheetsId(value) {
    const input = value.trim();
    const match = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/.exec(input);
    const id = match?.[1] ?? input;
    if (!/^[\w-]{15,120}$/.test(id)) throw new Error("스프레드시트 주소 또는 ID를 확인하세요.");
    return id;
  }

  async function googleApi(path = "", query = {}, body, method = "GET") {
    const endpoint = "https://sheets.googleapis.com/v4/spreadsheets/" + bookId + path;
    const response = await fetch(endpoint + "?" + new URLSearchParams(query), {
      method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (response.status === 401) throw new Error("Google 연결이 만료되었습니다. 다시 연결하세요.");
    if (response.status === 403) {
      const payload = await response.json().catch(() => ({}));
      const reasons = [...(payload.error?.details ?? []), ...(payload.error?.errors ?? [])]
        .map(detail => detail.reason);
      if (reasons.some(reason => ["SERVICE_DISABLED", "accessNotConfigured"].includes(reason))) {
        throw new Error("OAuth 클라이언트 ID를 만든 Google Cloud 프로젝트에서 Google Sheets API를 활성화한 뒤 다시 연결하세요.");
      }
      if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("insufficientPermissions") ||
          /insufficient authentication scopes/i.test(payload.error?.message ?? "")) {
        throw new Error("Google 연결을 다시 누르고 권한 화면에서 스프레드시트 액세스를 허용하세요.");
      }
      if (reasons.includes("ORG_RESTRICTION_VIOLATION") || reasons.includes("SECURITY_POLICY_VIOLATED")) {
        throw new Error("Google 조직 정책에서 Sheets API 접근을 차단했습니다. 학교 관리자에게 확인하세요.");
      }
      throw new Error(method === "GET"
        ? "연결한 Google 계정으로 이 시트를 직접 열 수 있는지 확인하세요. 열 수 있다면 Google Cloud 프로젝트의 Sheets API 사용 설정도 확인하세요."
        : "시트 또는 지출 범위를 편집할 권한이 없습니다. 같은 Google 계정의 편집 권한과 범위 보호 설정을 확인하세요.");
    }
    if (response.status === 400) {
      const payload = await response.json().catch(() => ({}));
      const detail = String(payload.error?.message ?? "");
      if (/range|grid/i.test(detail)) throw new Error("Google 시트의 탭 이름이나 읽기 범위를 확인하세요. " + detail);
      throw new Error("Google 시트 요청을 처리하지 못했습니다 (400). " + detail);
    }
    if (!response.ok) throw new Error("Google 시트 요청이 실패했습니다 (" + response.status + ").");
    return response.json();
  }

  function applyIndicatorRecords(programs, activityRows, departmentRows) {
    const history = new Map();
    const add = (code, indicator, value, date, overall) => {
      if (!code || !indicator || typeof value !== "number" || !Number.isFinite(value)) return;
      const key = JSON.stringify([String(code).trim(), String(indicator).trim()]);
      if (!history.has(key)) history.set(key, { values: [] });
      const item = history.get(key);
      if (!overall) {
        item.values.push(value);
        return;
      }
      const time = typeof date === "number" ? (date - 25569) * 86400000 : Date.parse(date);
      const sortDate = Number.isFinite(time) ? time : -Infinity;
      if (!item.overall || sortDate >= item.overall.date) item.overall = { date: sortDate, value };
    };
    for (const [, code, , , , indicator, value] of activityRows) add(code, indicator, value);
    for (const [date, code, indicator, value] of departmentRows) add(code, indicator, value, date, true);
    for (const program of programs) {
      if (!program.code) continue;
      for (const indicator of indicatorsFor(program)) {
        const item = history.get(JSON.stringify([program.code, indicator.indicator.trim()]));
        if (item) indicator.actual = aggregateIndicator(indicator, item.values, item.overall?.value);
      }
    }
  }

  function readOperationHistory(programs, activityRows, departmentRows, sheetIds) {
    const byCode = new Map(programs.filter(program => program.code).map(program => [program.code, program]));
    const entries = (rows, tab, department) => rows.flatMap((row, index) => {
      const [date, rawCode] = row;
      const program = byCode.get(String(rawCode ?? "").trim());
      if (!program) return [];
      const [, , third, fourth, fifth, sixth, seventh, memo] = row;
      const amount = department ? null : fifth;
      const indicatorName = String((department ? third : sixth) ?? "").trim();
      const value = department ? fourth : seventh;
      const expense = typeof amount === "number" && Number.isFinite(amount);
      const achievement = !!indicatorName && typeof value === "number" && Number.isFinite(value);
      if (!expense && !achievement) return [];
      const unit = indicatorsFor(program).find(indicator => indicator.indicator === indicatorName)?.unit ?? "";
      const displayedDate = typeof date === "number"
        ? new Date((date - 25569) * 86400000).toISOString().slice(0, 10) : String(date ?? "");
      return [{
        id: tab + ":" + (index + 2),
        programId: program.id,
        date: displayedDate,
        kinds: department ? ["programAverage"] : [
          ...(expense ? ["expense"] : []), ...(achievement ? ["indicator"] : [])
        ],
        label: String((department ? fifth : memo) || (expense ? fourth : indicatorName) || ""),
        department: department ? "" : String(third ?? ""),
        amount: expense ? amount : 0,
        sheetOperation: { tab, rowIndex: index + 1, original: row, department },
        expenseItems: expense ? [{ name: String(fourth ?? ""), amount }] : [],
        achievements: achievement ? [{ indicatorName, value, unit }] : [],
        sheetUrl: "https://docs.google.com/spreadsheets/d/" + bookId + "/edit#gid=" +
          sheetIds.get(tab) + "&range=A" + (index + 2)
      }];
    });
    return [...entries(activityRows, "지출·실적", false), ...entries(departmentRows, "부서입력", true)]
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function parseRows(metadata, result, indicatorRows = []) {
    const indicatorsByCode = new Map();
    for (const [rawCode, name, unit, , target, actual, note] of indicatorRows) {
      const code = String(rawCode ?? "").trim();
      const indicator = String(name ?? "").trim();
      if (!code || !indicator) continue;
      if (!indicatorsByCode.has(code)) indicatorsByCode.set(code, new Map());
      indicatorsByCode.get(code).set(indicator, {
        indicator, unit: String(unit ?? ""), target: Number(target) || 0,
        actual: Number(actual) || 0, indicatorNote: String(note ?? ""), sheetIndicator: true
      });
    }
    const tabs = metadata.sheets.map(sheet => sheet.properties);
    const links = new Map();
    for (const sheet of metadata.sheets) {
      for (const grid of sheet.data ?? []) {
        (grid.rowData ?? []).forEach((row, i) => {
          const cell = row.values?.[0];
          const url = cell?.hyperlink ?? cell?.textFormatRuns?.find(run => run.format?.link?.uri)?.format.link.uri;
          const match = url?.match(/#gid=(\d+)/);
          if (match && url.startsWith("https://docs.google.com/spreadsheets/d/" + bookId + "/")) {
            links.set(sheet.properties.title + ":" + (grid.startRow + i + 1), Number(match[1]));
          }
        });
      }
    }
    return result.valueRanges.flatMap((range, partIndex) => {
      const title = tabNames[partIndex];
      const parent = tabs.find(tab => tab.title === title);
      const [headers, ...rows] = range.values ?? [];
      const compact = headers?.[3] === "프로그램코드" && headers?.[10] === "상세 탭 이름";
      const simple = headers?.[3] === "예산 (원)" && headers?.[8] === "목표" && headers?.[9] === "실적";
      return rows.flatMap((source, index) => {
        let r = source;
        if (simple) {
          r = Array(27).fill("");
          for (const [original, basic] of [[0,0],[1,1],[2,2],[7,3],[8,4],[20,7],[22,8],[23,9]]) r[original] = source[basic] ?? "";
          if (headers[16] === "운영 유형" && headers[17] === "주관 학과·부서") {
            r[3] = source[16] ?? "";
            r[4] = source[17] ?? "";
          }
        } else if (compact) {
          r = Array(27).fill("");
          for (const [original, summary] of [[0,0],[1,1],[2,2],[3,4],[6,5],[7,6],[8,7],[22,11],[23,12],[26,10]]) {
            r[original] = source[summary] ?? "";
          }
        }
        if (typeof r[1] !== "string" || !r[1].trim() || r[1] === "#REF!") return [];
        const row = index + 5;
        const roomId = links.get(title + ":" + row);
        const room = tabs.find(tab => !tabNames.includes(tab.title) &&
          (roomId !== undefined ? tab.sheetId === roomId : tab.title === r[26]));
        const extraIndicators = [...(indicatorsByCode.get(String(r[24] ?? "").trim())?.values() ?? [])];
        const primary = !String(r[18] ?? "").trim() ? extraIndicators.shift() : undefined;
        const matching = extraIndicators.findIndex(item => item.indicator === String(r[18] ?? "").trim());
        const updatedPrimary = matching >= 0 ? extraIndicators.splice(matching, 1)[0] : primary;
        return [{
          id: "sheet-" + parent.sheetId + "-" + row,
          name: r[1], year: Number(r[0]) || 0, fund: String(r[2] ?? ""), part: labels[partIndex],
          lead: String(r[3] ?? ""), org: String(r[4] ?? ""), owner: String(r[5] ?? ""),
          completion: r[6] === "완료 (O)" ? "done" : r[6] === "미완료 (X)" ? "pending" : "in_progress",
          budget: Number(r[7]) || 0, spent: Number(r[8]) || 0,
          applicants: r[12] ?? null, requestedHours: r[13] ?? null, completions: r[14] ?? null, operatingHours: r[15] ?? null,
          indicatorCategory: String(r[17] ?? ""), indicator: String(r[18] ?? ""), indicatorDetail: String(r[19] ?? ""),
          unit: String(r[20] ?? ""), priorActual: r[21] === "" || r[21] === undefined ? null : Number(r[21]),
          target: Number(r[22]) || 0, actual: Number(r[23]) || 0,
          ...updatedPrimary, extraIndicators,
          code: String(r[24] ?? "").trim(), room, parent, row
        }];
      });
    });
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    message("sheetsStatus", "구글 시트에서 불러오는 중…");
    try {
      const tabs = await googleApi("", {
        fields: "sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))"
      });
      const partTabs = tabNames.map(name => {
        const properties = tabs.sheets.find(sheet => sheet.properties.title === name)?.properties;
        if (!properties) throw new Error(name + " 탭을 찾을 수 없습니다. 스프레드시트 주소와 탭 이름을 확인하세요.");
        return properties;
      });
      const rangeQuery = new URLSearchParams({ valueRenderOption: "UNFORMATTED_VALUE" });
      const metadataQuery = new URLSearchParams({
        fields: "sheets(properties(sheetId),data(startRow,rowData(values(hyperlink,textFormatRuns))))"
      });
      const readableParts = [];
      for (const tab of partTabs) {
        const { rowCount, columnCount } = tab.gridProperties;
        if (rowCount < 5 || columnCount < 2) continue;
        const endRow = Math.min(503, rowCount);
        const endColumn = columnCount >= 27 ? "AA" : String.fromCharCode(64 + columnCount);
        readableParts.push(tab.title);
        rangeQuery.append("ranges", quoteTab(tab.title) + "!A4:" + endColumn + endRow);
        if (columnCount >= 27) {
          metadataQuery.append("ranges", quoteTab(tab.title) + "!AA5:AA" + endRow);
        }
      }
      const indicatorSheet = tabs.sheets.find(sheet => sheet.properties.title === indicatorTab)?.properties;
      const indicatorRowCount = indicatorSheet?.gridProperties.rowCount ?? 0;
      const readIndicators = indicatorRowCount >= 2 && indicatorSheet.gridProperties.columnCount >= 7;
      if (readIndicators) rangeQuery.append("ranges", quoteTab(indicatorTab) + "!A2:G" + indicatorRowCount);
      const activityRanges = [["지출·실적", "H", 7], ["부서입력", "E", 4]].map(([name, end, columns]) => {
        const grid = tabs.sheets.find(sheet => sheet.properties.title === name)?.properties.gridProperties;
        if (!grid || grid.rowCount < 2 || grid.columnCount < columns) return false;
        rangeQuery.append("ranges", quoteTab(name) + "!A2:" + (grid.columnCount > columns ? end : String.fromCharCode(64 + columns)) + Math.min(5000, grid.rowCount));
        return true;
      });
      const [values, metadata] = await Promise.all([
        rangeQuery.has("ranges") ? googleApi("/values:batchGet", rangeQuery) : { valueRanges: [] },
        metadataQuery.has("ranges") ? googleApi("", metadataQuery) : { sheets: [] }
      ]);
      const rangesByPart = new Map(readableParts.map((name, index) => [name, values.valueRanges[index]]));
      const indicatorRows = readIndicators ? values.valueRanges[readableParts.length]?.values : undefined;
      let nextRange = readableParts.length + Number(readIndicators);
      const [activityRows, departmentRows] = activityRanges.map(read =>
        read ? values.valueRanges[nextRange++]?.values ?? [] : []);
      values.valueRanges = tabNames.map(name => rangesByPart.get(name) ?? {});
      const partsMetadata = new Map(metadata.sheets.map(sheet => [sheet.properties.sheetId, sheet.data]));
      tabs.sheets.forEach(sheet => { sheet.data = partsMetadata.get(sheet.properties.sheetId); });
      records = parseRows(tabs, values, indicatorRows);
      applyIndicatorRecords(records, activityRows, departmentRows);
      const templateHeaders = values.valueRanges.every(range => range.values?.[0]?.[24] === "프로그램코드");
      const sheetIds = new Map(tabs.sheets.map(({properties}) => [properties.title, properties.sheetId]));
      window.ctlSheetWritable = templateHeaders &&
        [indicatorTab, "지출·실적", "부서입력"].every(name => sheetIds.has(name));
      writeSheetIds = sheetIds;
      window.ctlSheetOperationRecords = readOperationHistory(records, activityRows, departmentRows, sheetIds);
      window.ctlSheetActive = true;
      programs = records;
      storageError = "";
      byId("add").disabled = false;
      byId("sheetsRefresh").hidden = false;
      byId("storageMode").textContent = "구글 스프레드시트 공용 데이터";
      byId("sheetsOpen").textContent = "구글 시트 연결됨";
      const reconnect = byId("programReconnect");
      if (reconnect && !reconnect.hidden) {
        reconnect.hidden = true;
        if (window.ctlSheetWritable) byId("formError").hidden = true;
        else {
          message("formError", "연결된 시트에서 앱 등록을 쓰려면 최신 CTL 템플릿의 탭과 열 구성이 필요합니다.");
          byId("formError").hidden = false;
        }
      }
      render();
      message("sheetsStatus", records.length + "개 프로그램을 불러왔습니다.");
    } catch (error) {
      message("sheetsStatus", error.message);
      throw error;
    } finally {
      loading = false;
    }
  }

  function loadGoogle() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (!gis) gis = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.onload = resolve;
      script.onerror = () => { gis = undefined; reject(new Error("Google 계정 연결 화면을 불러오지 못했습니다.")); };
      document.head.append(script);
    });
    return gis;
  }

  byId("sheetsOpen").onclick = () => {
    byId("sheetsDialog").showModal();
    loadGoogle().catch(error => message("sheetsStatus", error.message));
  };
  byId("sheetsClose").onclick = () => byId("sheetsDialog").close();
  byId("sheetsRefresh").onclick = () => refresh().catch(() => {});
  try {
    const config = JSON.parse(localStorage.getItem(configKey));
    byId("sheetsBook").value = config?.book ?? "";
    byId("sheetsClient").value = config?.client ?? "";
    if (config?.book && config?.client) {
      window.ctlSheetReconnect = true;
      byId("sheetsOpen").textContent = "구글 시트 다시 연결";
      message("sheetsStatus", "Google 계정으로 다시 연결하면 이 시트에 저장할 수 있습니다.");
      render();
    }
  } catch {}

  byId("sheetsForm").addEventListener("submit", async event => {
    event.preventDefault();
    try {
      const id = sheetsId(byId("sheetsBook").value);
      const client = byId("sheetsClient").value.trim();
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client)) throw new Error("OAuth 웹 클라이언트 ID를 확인하세요.");
      await loadGoogle();
      window.google.accounts.oauth2.initTokenClient({
        client_id: client,
        scope: "https://www.googleapis.com/auth/spreadsheets",
        callback: async response => {
          if (!response.access_token) {
            message("sheetsStatus", "Google 계정에서 스프레드시트 접근을 허용했는지 확인하세요.");
            return;
          }
          const previous = { bookId, token };
          bookId = id;
          token = response.access_token;
          try {
            await refresh();
            try { localStorage.setItem(configKey, JSON.stringify({ book: id, client })); } catch {}
          } catch {
            ({ bookId, token } = previous);
          }
        },
        error_callback: () => message("sheetsStatus", "Google 로그인 창을 열지 못했거나 닫았습니다.")
      }).requestAccessToken({ prompt: "" });
    } catch (error) {
      message("sheetsStatus", error.message);
    }
  });

  function displayExpenses(rows = []) {
    byId("sheetsExpenses").replaceChildren(...rows.filter(row => row.some(cell => cell !== "")).map(row => {
      const tr = document.createElement("tr");
      for (let i = 0; i < 3; i++) {
        const td = document.createElement("td");
        td.textContent = row[i] ?? "";
        tr.append(td);
      }
      return tr;
    }));
  }

  async function getExpenses(record) {
    if (!record.room) return;
    const path = "/values/" + encodeURIComponent(quoteTab(record.room.title) + "!D4:F");
    const result = await googleApi(path);
    if (active === record) displayExpenses(result.values);
  }

  const cells = values => ({ values: values.map(value => value == null ? {} : {
    userEnteredValue: typeof value === "number" ? { numberValue: value } : { stringValue: value }
  }) });
  const append = (tab, rows) => ({ appendCells: {
    sheetId: writeSheetIds.get(tab), rows: rows.map(cells), fields: "userEnteredValue"
  } });
  const metricRows = (code, program) => indicatorsFor(program).filter(item => item.indicator).map(item => [
    code, item.indicator, item.unit, indicatorAggregation(item) === "average" ? "평균" : "합계", item.target,
    null, item.indicatorNote ?? ""
  ]);
  async function write(requests) {
    await googleApi(":batchUpdate", {}, { requests }, "POST");
    try {
      await refresh();
    } catch {
      message("sheetsStatus", "저장했습니다. 최신 기록을 다시 불러오세요.");
    }
  }

  const updateRow = (sheetId, rowIndex, columnIndex, values) => ({ updateCells: {
    start: { sheetId, rowIndex, columnIndex }, rows: [cells(values)], fields: "userEnteredValue"
  } });
  const programValues = program => [program.year, program.name, program.fund, program.lead, program.org, program.owner,
      completionStatus(program) === "done" ? "완료 (O)" : completionStatus(program) === "pending" ? "미완료 (X)" : "운영중",
      program.budget];

  function insertMetrics(requests, metrics) {
    if (!metrics.length) return;
    const sheetId = writeSheetIds.get(indicatorTab);
    const range = (startRowIndex, endRowIndex) => ({
      sheetId, startRowIndex, endRowIndex, startColumnIndex: 5, endColumnIndex: 6
    });
    requests.push({ insertDimension: {
      range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + metrics.length },
      inheritFromBefore: false
    } }, { copyPaste: {
      source: range(1 + metrics.length, 2 + metrics.length),
      destination: range(1, 1 + metrics.length), pasteType: "PASTE_FORMULA"
    } });
    const rowIndex = 1;
    for (const [offset, metric] of metrics.entries()) {
      for (const [columnIndex, values] of [[0, metric.slice(0, 5)], [6, [metric[6]]]]) {
        requests.push({ updateCells: { start: { sheetId: writeSheetIds.get(indicatorTab),
          rowIndex: rowIndex + offset, columnIndex }, rows: [cells(values)], fields: "userEnteredValue" } });
      }
    }
  }

  async function editSheetProgram(program, existing) {
    const sheetId = writeSheetIds.get(existing.parent.title);
    if (!existing.code || program.part !== existing.part) {
      throw new Error("구글 시트에서 프로그램코드와 파트를 확인하세요.");
    }
    const programRange = quoteTab(existing.parent.title) + "!Y5:Y503";
    const metricRange = quoteTab(indicatorTab) + "!A2:B";
    const [partRows, indicators] = (await googleApi("/values:batchGet",
      new URLSearchParams([["ranges", programRange], ["ranges", metricRange]]))).valueRanges;
    const matchingRows = (partRows?.values ?? []).flatMap(([code], i) =>
      String(code ?? "").trim() === existing.code ? [i + 4] : []);
    if (matchingRows.length !== 1) throw new Error("시트에서 프로그램코드를 한 건만 찾을 수 있어야 저장할 수 있습니다.");
    const rowIndex = matchingRows[0];
    const requests = [updateRow(sheetId, rowIndex, 0, programValues(program))];
    const added = [];
    const indicatorSheetId = writeSheetIds.get(indicatorTab);
    const metrics = metricRows(existing.code, program);
    const names = new Set(metrics.map(metric => metric[1]));
    if (names.size !== metrics.length) throw new Error("같은 성과지표명을 두 번 사용할 수 없습니다.");
    for (const metric of metrics) {
      const matching = (indicators?.values ?? []).flatMap(([code, name], i) =>
        String(code ?? "").trim() === existing.code && String(name ?? "").trim() === metric[1] ? [i + 1] : []);
      if (matching.length > 1) throw new Error("성과지표 탭에 같은 이름의 지표가 두 번 등록되어 있습니다.");
      if (matching.length === 1) {
        requests.push(updateRow(indicatorSheetId, matching[0], 2, metric.slice(2, 5)),
          updateRow(indicatorSheetId, matching[0], 6, [metric[6]]));
      } else if (!existing.sheetIndicator && existing.indicator === metric[1]) {
        requests.push(updateRow(sheetId, rowIndex, 20, [program.unit]),
          updateRow(sheetId, rowIndex, 22, [program.target]));
      } else if (indicatorsFor(existing).some(item => item.indicator === metric[1])) {
        throw new Error("시트에서 성과지표가 변경되었습니다. 최신 기록을 불러온 뒤 다시 수정하세요.");
      } else {
        added.push(metric);
      }
    }
    insertMetrics(requests, added);
    await write(requests);
  }

  window.ctlSheetSaveProgram = async (program, existing) => {
    if (existing) return editSheetProgram(program, existing);
    const tab = tabNames[labels.indexOf(program.part)];
    const sheetId = writeSheetIds.get(tab);
    if (records.some(item => item.parent.title === tab && item.row >= 503)) {
      throw new Error("파트 탭의 등록 범위가 가득 찼습니다.");
    }
    const code = crypto.randomUUID();
    const row = programValues(program);
    const update = (columnIndex, values) => ({ updateCells: {
      start: { sheetId, rowIndex: 4, columnIndex }, rows: [cells(values)], fields: "userEnteredValue"
    } });
    const requests = [{ insertDimension: {
      range: { sheetId, dimension: "ROWS", startIndex: 4, endIndex: 5 }, inheritFromBefore: false
    } }, { copyPaste: {
      source: { sheetId, startRowIndex: 5, endRowIndex: 6, startColumnIndex: 8, endColumnIndex: 12 },
      destination: { sheetId, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 8, endColumnIndex: 12 },
      pasteType: "PASTE_FORMULA"
    } }, update(0, row), update(16, [program.teachers.map(member => [member.name, member.type, member.affiliation].filter(Boolean).join(" / ")).join("\n")]), update(24, [code])];
    const metrics = metricRows(code, program);
    insertMetrics(requests, metrics);
    await write(requests);
  };
  window.ctlSheetSaveOperation = async (program, record) => {
    if (!program.code) throw new Error("파트 탭 Y열에 프로그램코드를 입력하고 최신 기록을 다시 불러오세요.");
    const achievements = operationAchievements(record);
    const date = record.date;
    if (hasOperation(record, "programAverage")) {
      const result = await googleApi("/values/" + encodeURIComponent(quoteTab("부서입력") + "!B2:C5000"));
      if ((result.values ?? []).some(([code, indicator]) =>
        String(code) === program.code && achievements.some(item => item.indicatorName === indicator))) {
        throw new Error("이미 등록한 전체 값은 구글 시트 부서입력 탭에서 수정하세요.");
      }
      await write([append("부서입력", achievements.map(item =>
        [date, program.code, item.indicatorName, item.value, record.label]))]);
      return;
    }
    const faculty = operationFaculty(record).map(member => member.name + " (" + teacherLabel(member.type) + ")").join(", ");
    const expenses = (record.expenseItems ?? []).map(item =>
      [date, program.code, record.department, item.name, item.amount, null, null, [record.label, faculty].filter(Boolean).join(" · ")]);
    const metrics = achievements.map(item =>
      [date, program.code, record.department, null, null, item.indicatorName, item.value, [record.label, faculty].filter(Boolean).join(" · ")]);
    await write([append("지출·실적", [...expenses, ...metrics])]);
  };

  const operationEditor = document.createElement("dialog");
  operationEditor.setAttribute("aria-labelledby", "sheetOperationEditTitle");
  operationEditor.innerHTML = `
    <form>
      <div class="row"><h2 id="sheetOperationEditTitle">지출·실적 수정</h2>
        <button class="secondary" type="button" aria-label="닫기">✕</button></div>
      <div class="fields">
        <label>날짜<input name="date" type="date" required></label>
        <label>학과명<input name="department" maxlength="100"></label>
        <label>지출 항목<input name="item" maxlength="100"></label>
        <label>금액 (원)<input name="amount" type="number" min="0" step="1"></label>
        <label class="wide">메모<textarea name="memo" rows="2"></textarea></label>
      </div>
      <fieldset class="detail-section">
        <legend>성과 내역</legend>
        <div data-achievements></div>
        <button class="secondary" type="button" data-add-achievement>＋ 성과지표 추가</button>
      </fieldset>
      <p class="notice" role="alert"></p>
      <button class="primary" type="submit">저장</button>
    </form>`;
  document.body.append(operationEditor);
  const editForm = operationEditor.querySelector("form");
  const editSubmit = editForm.querySelector('[type="submit"]');
  const editError = editForm.querySelector('[role="alert"]');
  const achievementRows = editForm.querySelector("[data-achievements]");
  let operationToEdit;
  let editIndicators = [];
  function addEditAchievement(achievement = {}) {
    const row = byId("operationAchievementTemplate").content.firstElementChild.cloneNode(true);
    const select = row.querySelector("select");
    const options = [...editIndicators];
    if (achievement.indicatorName && !options.some(item => item.indicator === achievement.indicatorName)) {
      options.push({ indicator: achievement.indicatorName, unit: achievement.unit });
    }
    select.replaceChildren(new Option("성과지표 선택", ""), ...options.map(item =>
      new Option(item.indicator + (item.unit ? " (" + item.unit + ")" : ""), item.indicator)));
    select.value = achievement.indicatorName ?? "";
    row.querySelector("input").value = achievement.value ?? "";
    row.querySelector("button").onclick = () => row.remove();
    achievementRows.append(row);
    return select;
  }
  editForm.querySelector("[data-add-achievement]").onclick = () => addEditAchievement().focus();
  editForm.querySelector('[aria-label="닫기"]').onclick = () => {
    if (!editSubmit.disabled) operationEditor.close();
  };
  operationEditor.addEventListener("cancel", event => {
    if (editSubmit.disabled) event.preventDefault();
  });
  window.ctlSheetEditOperation = id => {
    const record = window.ctlSheetOperationRecords?.find(item => item.id === id);
    const program = records.find(item => item.id === record?.programId);
    if (!window.ctlSheetActive || !record?.sheetOperation || !program) return;
    operationToEdit = record;
    const { original, department: overall } = record.sheetOperation;
    const [, , department, item, amount, , , memo] = original;
    editIndicators = indicatorsFor(program).filter(item => item.indicator);
    Object.entries({ date: record.date, department: overall ? "" : department, item: overall ? "" : item,
      amount: overall ? "" : amount, memo: overall ? amount : memo }).forEach(([field, value]) => {
      editForm.elements.namedItem(field).value = value ?? "";
    });
    for (const field of ["department", "item", "amount"]) editForm.elements.namedItem(field).closest("label").hidden = overall;
    achievementRows.replaceChildren();
    for (const achievement of record.achievements) addEditAchievement(achievement);
    editError.textContent = "";
    operationEditor.showModal();
  };
  async function updateSheetOperation(record, values, achievements) {
    const { tab, rowIndex, original, department: overall } = record.sheetOperation;
    const row = rowIndex + 1;
    const end = overall ? "E" : "H";
    const range = encodeURIComponent(quoteTab(tab) + "!A" + row + ":" + end + row);
    const result = await googleApi("/values/" + range, { valueRenderOption: "UNFORMATTED_VALUE" });
    const current = result.values?.[0] ?? [];
    if (Array.from({ length: overall ? 5 : 8 }, (_, index) =>
      (current[index] ?? "") !== (original[index] ?? "")).some(Boolean)) {
      throw new Error("시트의 해당 행이 변경됐습니다. 최신 기록을 불러온 뒤 다시 수정하세요.");
    }
    const date = typeof original[0] === "number"
      ? Date.parse(values.date + "T00:00:00Z") / 86400000 + 25569 : values.date;
    const [first, ...additional] = achievements;
    const sheetId = writeSheetIds.get(tab);
    if (overall) {
      const existing = await googleApi("/values/" + encodeURIComponent(quoteTab(tab) + "!B2:C5000"));
      const names = new Set(achievements.map(item => item.name));
      if ((existing.values ?? []).some(([code, name], index) =>
        index + 1 !== rowIndex && String(code ?? "").trim() === String(original[1]).trim() && names.has(name))) {
        throw new Error("부서입력에 이미 등록된 지표가 있습니다. 해당 기록에서 수정하세요.");
      }
    }
    const fields = overall ? [[0, date], [2, first.name], [3, first.value], [4, values.memo]] :
      [[0, date], [2, values.department], [3, values.item], [4, values.amount], [5, first?.name], [6, first?.value], [7, values.memo]];
    const requests = fields.filter(([column, value]) => (original[column] ?? "") !== (value ?? ""))
      .map(([column, value]) => updateRow(sheetId, rowIndex, column, [value]));
    if (additional.length) requests.push(append(tab, additional.map(item => overall
      ? [date, original[1], item.name, item.value, values.memo]
      : [date, original[1], values.department, null, null, item.name, item.value, values.memo])));
    if (requests.length) await write(requests);
  }
  editForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (editSubmit.disabled || !operationToEdit) return;
    const values = Object.fromEntries(new FormData(editForm));
    values.item = values.item.trim();
    values.amount = values.amount === "" ? null : Number(values.amount);
    const achievements = [...achievementRows.children].map(row => ({
      name: row.querySelector("select").value,
      value: parseIndicatorNumber(row.querySelector("input").value)
    }));
    if (achievements.some(item => !item.name || !Number.isFinite(item.value)) ||
        new Set(achievements.map(item => item.name)).size !== achievements.length) {
      editError.textContent = "성과지표와 달성값을 확인하세요. 같은 지표는 한 번만 선택할 수 있습니다.";
      return;
    }
    const overall = operationToEdit.sheetOperation.department;
    const hasExpense = !overall && !!(values.item || values.amount != null);
    if (hasExpense && (!values.item || !Number.isSafeInteger(values.amount) || values.amount < 0)) {
      editError.textContent = "지출 항목과 원 단위 금액을 확인하세요.";
      return;
    }
    if (!hasExpense && !achievements.length) {
      editError.textContent = "지출 또는 성과 내역을 입력하세요.";
      return;
    }
    editSubmit.disabled = true;
    editError.textContent = "";
    try {
      await updateSheetOperation(operationToEdit, values, achievements);
      operationEditor.close();
    } catch (error) {
      editError.textContent = error.message;
    } finally {
      editSubmit.disabled = false;
    }
  });

  window.ctlSheetProgram = id => {
    if (!window.ctlSheetActive) return false;
    active = records.find(record => record.id === id);
    if (!active) return true;
    byId("sheetsProgramTitle").textContent = active.name;
    byId("sheetsProgramInfo").textContent = active.part + " · " + active.fund + " · 예산 " + won(active.budget) + " · 집행 " + won(active.spent);
    byId("sheetsProgramLink").href = "https://docs.google.com/spreadsheets/d/" + bookId + "/edit#gid=" +
      (active.room?.sheetId ?? active.parent.sheetId) + (active.room ? "" : "&range=B" + active.row);
    byId("sheetsExpenseForm").hidden = !active.room;
    byId("sheetsExpenseForm").reset();
    displayExpenses();
    message("sheetsProgramStatus", active.room ? "" : "이 프로그램의 예산과 실적은 구글 시트에서 수정할 수 있습니다.");
    byId("sheetsProgram").showModal();
    getExpenses(active).catch(error => message("sheetsProgramStatus", error.message));
    return true;
  };

  byId("sheetsProgramClose").onclick = () => { if (!busy) byId("sheetsProgram").close(); };
  byId("sheetsProgram").addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  byId("sheetsExpenseForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !active?.room) return;
    const record = active;
    const form = event.currentTarget;
    const values = new FormData(form);
    const item = String(values.get("item") ?? "").trim();
    const amount = Number(values.get("amount"));
    const date = String(values.get("date") ?? "");
    if (!item || !Number.isSafeInteger(amount) || amount <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      message("sheetsProgramStatus", "지출일, 항목 및 원 단위 금액을 확인하세요.");
      return;
    }
    busy = true;
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    message("sheetsProgramStatus", "지출을 저장하는 중…");
    try {
      const headerRange = encodeURIComponent(quoteTab(record.room.title) + "!D3:F3");
      const header = await googleApi("/values/" + headerRange);
      if (!["지출일|지출 항목|금액 (원)", "지출일|집행항목|금액 (원)"].includes(header.values?.[0]?.join("|"))) {
        throw new Error("상세 탭에서 지출 표를 찾을 수 없습니다.");
      }
      const dateSerial = (Date.parse(date + "T00:00:00Z") - Date.UTC(1899, 11, 30)) / 86400000;
      // Append a new row by stable sheet ID without shifting the detail form.
      await googleApi(":batchUpdate", {}, { requests: [{ appendCells: {
        sheetId: record.room.sheetId,
        rows: [{ values: [{}, {}, {},
          { userEnteredValue: { numberValue: dateSerial }, userEnteredFormat: { numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" } } },
          { userEnteredValue: { stringValue: item } },
          { userEnteredValue: { numberValue: amount }, userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: "#,##0" } } }
        ] }],
        fields: "userEnteredValue,userEnteredFormat"
      } }] }, "POST");
      form.reset();
      message("sheetsProgramStatus", "지출을 저장했습니다.");
      try {
        await Promise.all([getExpenses(record), refresh()]);
        const updated = records.find(p => p.room?.sheetId === record.room.sheetId);
        if (updated) byId("sheetsProgramInfo").textContent = updated.part + " · " + updated.fund + " · 예산 " + won(updated.budget) + " · 집행 " + won(updated.spent);
      } catch {
        message("sheetsProgramStatus", "지출은 저장되었습니다. 연결 메뉴에서 최신 기록을 다시 불러오세요.");
      }
    } catch (error) {
      message("sheetsProgramStatus", error.message + " 같은 지출을 다시 입력하기 전에 시트에서 저장 여부를 확인하세요.");
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
})();
