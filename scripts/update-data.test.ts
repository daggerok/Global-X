/// <reference types="bun" />
/// <reference lib="esnext" />
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOSED_FUNDS, REMOVED_FUNDS,
  CONTROL_NAMES,
  HOLDINGS_GUARD_RELAX,
  NO_RETURNS_BASIS,
  OFFICIAL_RETURNS_BASIS,
  closedFund,
  extractNextFlightText,
  fetchWithRetry,
  formatGlobalXDate,
  globalxFundPageUrl,
  globalxHoldingTicker,
  globalxHoldingsCsvUrl,
  holdingsGuard,
  holdingsWeightCount,
  installSystemCa,
  isGlobalXFundInLiquidation,
  isCertError,
  keepPublishedAmountPrecision,
  main,
  nportHoldingsSheet,
  nportIsFresh,
  nportTickers,
  parseGlobalXDistributionHistory,
  parseGlobalXDistributionInfo,
  parseGlobalXDocuments,
  parseGlobalXFundDetails,
  parseGlobalXHoldingsCsv,
  parseGlobalXLineup,
  parseGlobalXPerformanceSection,
  parseNportFiling,
  parseSecCompanyNames,
  parseSecFundTickers,
  parseYahooChart,
  passesDataFilters,
  paymentsPerYear,
  positiveYieldOrNull,
  readConfig,
  resolveControls,
  runtimeControls,
  sanitizeTicker,
  setFetchTuningForTests,
  challengeWarning,
  newestNavDay,
  parseProxyFundPage,
  recentWeekdays,
  toIsoDate,
  withMetricsContract,
  writeIfChanged,
  yahooChartUrl,
  cliFlags, CLI_FLAGS_HELP,
} from "./update-data.ts";
import { navDay, oldNavText } from "../src/nav-date";

// Shared hygiene: pinned zone, no inherited control variables, restored globals
const savedFetch = globalThis.fetch;
const savedError = console.error;
const savedLog = console.log;
const savedTz = process.env.TZ;
const savedEnv = { ...process.env };
const configFile = () => JSON.parse(readFileSync(new URL("./update-data.config.json", pathToFileURL(__filename).href), "utf8"));
const dirs: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "globalx-")); dirs.push(d); return d; };

beforeEach(() => {
  process.env.TZ = "UTC";
  for (const name of [...CONTROL_NAMES, "GITHUB_STEP_SUMMARY", "HISTORICAL_PAGE_SIZE"]) delete process.env[name];
  for (const name of Object.keys(process.env)) if (name.startsWith("GLOBALX_")) delete process.env[name];
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  console.error = savedError;
  console.log = savedLog;
  process.exitCode = 0;
  setFetchTuningForTests(45_000, 1500);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
});

function flightHtml(chunks: string[]): string {
  return `<script>self.__next_f.push([1,${JSON.stringify(chunks.join("\n"))}])</script>`;
}
// One panel row of the 2026-10 fund page: a label span, then a data-card-value span
const li = (label: string, value: string) => `["$","li",${JSON.stringify(label)},{"children":[["$","span",null,{"className":"text-xs font-semibold text-muted-foreground","children":${JSON.stringify(label)}}],["$","span","data-card-value-0",{"className":"v","children":${JSON.stringify(value)}}]]}]`;
const metricCard = (label: string, value: string) => `["$","div","distribution-history-metric-card-${label}-undefined-0",{"children":[["$","p",null,{"children":[${JSON.stringify(label)},false]}],["$","p",null,{"className":"font-bold","children":${JSON.stringify(value)}}]]}]`;
const lineupRows = (rows: object[]) => flightHtml([`5:["$","$L5b",null,{"rows":${JSON.stringify(rows)}}]`]);
// N-PORT-P samples: a U.S. equity, a Treasury note with a ticker but no weight, a future whose reference instrument is SPY
const NPORT_MRK = '<invstOrSec><name>MERCK &amp; CO INC</name><cusip>58933Y105</cusip><identifiers><isin value="US58933Y1055"/></identifiers><balance>37710468.00000000</balance><curCd>USD</curCd><valUSD>1200</valUSD><pctVal>60</pctVal><assetCat>EC</assetCat></invstOrSec>';
const NPORT_NOTE = '<invstOrSec><name>UNITED STATES TREASURY NOTE</name><cusip>91282CJL6</cusip><identifiers><ticker value="T"/></identifiers><balance>1000000</balance><curCd>USD</curCd><valUSD>990000</valUSD><assetCat>DBT</assetCat><debtSec><maturityDt>2028-01-31</maturityDt><annualizedRt>3.5</annualizedRt></debtSec></invstOrSec>';
const NPORT_FUTURE = '<invstOrSec><name>DJIA MINI E-CBOT</name><cusip>000000000</cusip><identifiers><other otherDesc="Bloomberg Identifier" value="BBG01VKPGXL9"/></identifiers><curCd>USD</curCd><valUSD>800</valUSD><pctVal>40</pctVal><assetCat>DE</assetCat><derivativeInfo><futrDeriv derivCat="FUT"><descRefInstrmnt><otherRefInst><identifiers><cusip value="78462F103"/><ticker value="SPY"/></identifiers></otherRefInst></descRefInstrmnt></futrDeriv></derivativeInfo></invstOrSec>';
const nportXml = (seriesId: string, period: string, positions: string[]) => `<edgarSubmission><genInfo><regName>Global X Funds</regName><regCik>0001432353</regCik><seriesName>Global X Alpha Index ETF</seriesName><seriesId>${seriesId}</seriesId><repPdDate>${period}</repPdDate></genInfo><fundInfo><netAssets>2000</netAssets></fundInfo><invstOrSecs>${positions.join("")}</invstOrSecs></edgarSubmission>`;
const NPORT_XML = nportXml("S000099001", "2026-09-30", [NPORT_MRK, NPORT_NOTE, NPORT_FUTURE]);

describe("controls", () => {
  test("precedence is file < advanced < nonblank input < env, blank input inherits", () => {
    const c = resolveControls({ CONCURRENCY: 2, TICKERS: "PAVE" }, { CONCURRENCY: 3, TICKERS: "AIQ" }, { CONCURRENCY: "4", TICKERS: "" }, { CONCURRENCY: "5" });
    expect([c.CONCURRENCY, c.TICKERS]).toEqual(["5", "AIQ"]);
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }, { CONCURRENCY: "4" }).CONCURRENCY).toBe("4");
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }).CONCURRENCY).toBe("3");
    expect(resolveControls({ CONCURRENCY: 2 }, {}, { CONCURRENCY: "" }).CONCURRENCY).toBe("2");
    expect(resolveControls({ TICKERS: "PAVE" }, { TICKERS: "" }, { TICKERS: "" }).TICKERS).toBe("");
    expect(resolveControls({ SKIP_YAHOO: true }, {}, {}, { SKIP_YAHOO: "false" }).SKIP_YAHOO).toBe("false");
  });

  test("scheduled path equals the config defaults, keys match CONTROL_NAMES, return filters default to ':'", () => {
    const defaults = configFile();
    expect(resolveControls(defaults, {}, {}, {})).toEqual(Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, String(v)])));
    expect(Object.keys(defaults).sort()).toEqual([...CONTROL_NAMES].sort());
    for (const [key, value] of Object.entries(defaults)) if (/^(PERFORMANCE|TOTAL_RETURN)_/.test(key)) expect(value).toBe(":");
    expect(defaults.SEC_UA).toBe("");
  });

  test("config defaults parse into the documented runtime values", async () => {
    const config = readConfig(resolveControls(configFile()));
    expect(config).toMatchObject({ tickers: [], maxFetches: 0, requestSleep: 2, concurrency: 2, holdingsPageSize: 250, historyPageSize: 1000, maxRetries: 3, historyRange: "max", storeRawDownloads: false, edgarFallback: false, skipYahoo: false, skipGlobalX: false });
    expect(config.aumRange).toBeUndefined();
    expect((await runtimeControls({})).REQUEST_SLEEP).toBe(String(configFile().REQUEST_SLEEP));
    expect((await runtimeControls({ REQUEST_SLEEP: "0", TICKERS: "PAVE" })).TICKERS).toBe("PAVE");
  });

  test.each([
    ["unknown key", { UNKNOWN: 1 }], ["LF injection", { SEC_UA: "x\nEVIL=yes" }], ["CR injection", { SEC_UA: "x\rfoo" }],
    ["CONCURRENCY 0", { CONCURRENCY: 0 }], ["MAX_RETRIES 0", { MAX_RETRIES: 0 }], ["MAX_RETRIES -1", { MAX_RETRIES: -1 }],
    ["fractional MAX_FETCHES", { MAX_FETCHES: 1.5 }], ["negative REQUEST_SLEEP", { REQUEST_SLEEP: "-1" }], ["bad boolean", { VERBOSE: "maybe" }],
    ["bad range", { AUM: "1:2:3" }], ["reversed range", { TER: "2:1" }], ["array TICKERS", { TICKERS: ["PAVE"] }], ["object TICKERS", { TICKERS: { a: 1 } }],
    ["bad USE_SYSTEM_CA", { USE_SYSTEM_CA: "maybe" }], ["bad HISTORY_RANGE", { HISTORY_RANGE: "6mo" }],
  ])("strict validation rejects %s", (_name, advanced) => {
    expect(() => resolveControls({}, advanced as any)).toThrow();
  });
  test("cli flags set their env vars", () => { expect(cliFlags(["-l", "3", "-p", "2"]).env).toEqual({ MAX_FETCHES: "3", CONCURRENCY: "2" }); expect(CLI_FLAGS_HELP).toContain("--limit"); expect(CLI_FLAGS_HELP).toContain("for tests"); });
});

describe("controls 2", () => {
  test("strict validation rejects non-object input, NUL in env, bad tickers and bad HISTORY_RANGE", () => {
    for (const value of [null, []]) expect(() => resolveControls(value as any)).toThrow();
    expect(() => resolveControls({}, [] as any)).toThrow();
    expect(() => resolveControls({}, {}, {}, { SEC_UA: "x\0bad" })).toThrow();
    expect(() => readConfig({ TICKERS: "PAVE, ???" })).toThrow();
    expect(readConfig({ TICKERS: "pave;aiq" }).tickers).toEqual(["PAVE", "AIQ"]);
    const now = Date.parse("2026-10-02T00:00:00Z");
    for (const bad of ["6mo", "ytd", "0y", "-1y", "abc", "5"]) {
      expect(() => resolveControls(configFile(), {}, {}, { HISTORY_RANGE: bad })).toThrow();
      expect(() => yahooChartUrl("SIL", bad, now)).toThrow();
    }
    expect(readConfig(resolveControls(configFile(), {}, {}, { HISTORY_RANGE: "10Y" })).historyRange).toBe("10y");
  });

  test("USE_SYSTEM_CA is case-insensitive and brand and legacy env aliases work", () => {
    for (const mode of ["auto", "true", "false"]) expect(resolveControls(configFile(), {}, {}, { USE_SYSTEM_CA: mode.toUpperCase() }).USE_SYSTEM_CA).toBe(mode);
    expect(resolveControls(configFile()).USE_SYSTEM_CA).toBe("auto");
    expect(resolveControls(configFile(), {}, {}, { GLOBALX_CONCURRENCY: "7" }).CONCURRENCY).toBe("7");
    expect(resolveControls(configFile(), {}, {}, { GLOBALX_CONCURRENCY: "7", CONCURRENCY: "3" }).CONCURRENCY).toBe("7");
    expect(resolveControls(configFile(), {}, {}, { GLOBALX_TICKERS: "" }).TICKERS).toBe("");
    expect(() => resolveControls(configFile(), {}, {}, { GLOBALX_CONCURRENCY: "0" })).toThrow();
    expect(resolveControls({}, {}, {}, { HISTORICAL_PAGE_SIZE: "500" }).HISTORY_PAGE_SIZE).toBe("500");
    expect(resolveControls({}, {}, {}, { HISTORICAL_PAGE_SIZE: "500", HISTORY_PAGE_SIZE: "600" }).HISTORY_PAGE_SIZE).toBe("600");
  });

  test("system CA handling: cert errors are detected and auto mode re-executes once", async () => {
    expect(isCertError({ code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" })).toBe(true);
    expect(isCertError(new Error("fetch failed", { cause: new Error("unable to get local issuer certificate") }))).toBe(true);
    expect(isCertError({ code: "ECONNRESET", message: "socket hang up" })).toBe(false);
    console.error = () => {};
    let calls = 0;
    const reexec = (): never => { calls += 1; return undefined as never; };
    globalThis.fetch = (async () => new Response("ok")) as unknown as typeof fetch;
    const plain = globalThis.fetch;
    installSystemCa("false", reexec, false);
    installSystemCa("auto", reexec, true);
    expect(globalThis.fetch).toBe(plain);
    installSystemCa("true", reexec, false);
    expect(calls).toBe(1);
    const errors = [Object.assign(new Error("fetch failed"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }), new Error("ECONNRESET"), null];
    let i = 0;
    globalThis.fetch = (async () => { const e = errors[i++]; if (e) throw e; return new Response("ok"); }) as unknown as typeof fetch;
    installSystemCa("auto", reexec, false);
    await globalThis.fetch("https://example.invalid/");
    expect(calls).toBe(2);
    await expect(globalThis.fetch("https://example.invalid/")).rejects.toThrow("ECONNRESET");
    expect(await (await globalThis.fetch("https://example.invalid/")).text()).toBe("ok");
    expect(calls).toBe(2);
  });
});

describe("parsing", () => {
  test("SEC EDGAR fallback (shared nport-reader): ticker map, N-PORT sheet with empty missing numbers, no derivative identifiers, tickers only for U.S. equities", () => {
    const map = parseSecFundTickers({ fields: ["cik", "seriesId", "classId", "symbol"], data: [[1432353, "S000022380", "C000064234", "PAVE"], [1432353, "S000029546", "C000090733", "PFFD"]] });
    expect(map.get("PAVE")).toEqual({ cik: "0001432353", seriesId: "S000022380", classId: "C000064234" });
    const filing = parseNportFiling(NPORT_XML);
    expect([filing.seriesId, filing.repPdDate, filing.netAssets, filing.positions.length]).toEqual(["S000099001", "2026-09-30", 2000, 3]);
    const names = parseSecCompanyNames({ 0: { ticker: "MRK", title: "Merck & Co., Inc." }, 1: { ticker: "T", title: "AT&T INC." } });
    const rows = nportHoldingsSheet(filing, nportTickers(filing.positions, names));
    expect(rows[0]).toEqual({ Name: "MERCK & CO INC", Ticker: "MRK", Identifier: "58933Y105", Weight: "60%", "Market Value": "1200", "Shares Held": "37710468", "Asset Category": "EC" });
    // the Treasury note keeps no ticker (a bond is no "T" for AT&T) and an empty weight, never 0; the future keeps its own id, not SPY's
    expect(rows.slice(1).map((row) => [row.Ticker, row.Identifier, row.Weight, row["Asset Category"]])).toEqual([["-", "91282CJL6", "", "DBT"], ["-", "BBG01VKPGXL9", "40%", "DE"]]);
    // a preferred share (EP) of Merck never takes the common share's ticker (GLOBALX-3: PFFD rows by issuer name)
    const preferred = parseNportFiling(nportXml("S000099001", "2026-09-30", [NPORT_MRK.replace("<assetCat>EC</assetCat>", "<assetCat>EP</assetCat>").replace("58933Y105", "58933Y204")]));
    expect(nportHoldingsSheet(preferred, nportTickers(preferred.positions, names)).map((row) => [row.Ticker, row.Identifier])).toEqual([["-", "58933Y204"]]);
    // the issuer-name match reads "PUBLIC LIMITED COMPANY" and dotted abbreviations like SEC's "plc" and undotted titles (PAVE: Eaton)
    const eaton = parseNportFiling(nportXml("S000099001", "2026-09-30", [NPORT_MRK.replace("MERCK &amp; CO INC", "EATON CORPORATION PUBLIC LIMITED COMPANY").replace("58933Y105", "G29183103").replace(/<identifiers>.*?<\/identifiers>/, ""), NPORT_MRK.replace("MERCK &amp; CO INC", "N.V. Example Holdings N.V.").replace("58933Y105", "N0000X104").replace(/<identifiers>.*?<\/identifiers>/, "")]));
    expect(nportTickers(eaton.positions, parseSecCompanyNames({ 0: { ticker: "ETN", title: "Eaton Corp plc" }, 1: { ticker: "NVEX", title: "NV Example Holdings NV" } }))).toEqual(["ETN", "NVEX"]);
    // spaced initials are one word (SEC's "C H ROBINSON"), a leading US stays (U.S. Bancorp is not The Bancorp) and a backslash EDGAR suffix is dropped
    const stock = (name: string, cusip: string) => NPORT_MRK.replace("MERCK &amp; CO INC", name).replace("58933Y105", cusip).replace(/<identifiers>.*?<\/identifiers>/, "");
    const banks = parseNportFiling(nportXml("S000099001", "2026-09-30", [stock("US Bancorp", "902973304"), stock("Bancorp Inc/The", "05969A105"), stock("CH Robinson Worldwide Inc", "12541W209")]));
    expect(nportTickers(banks.positions, parseSecCompanyNames({ 0: { ticker: "USB", title: "US BANCORP \\DE\\" }, 1: { ticker: "TBBK", title: "Bancorp, Inc." }, 2: { ticker: "CHRW", title: "C H ROBINSON WORLDWIDE, INC." } }))).toEqual(["USB", "TBBK", "CHRW"]);
  });

  test("catalog: the 2026-10 client table rows are read, missing values become null", () => {
    const rows = lineupRows([
      { ticker: "SMRZ", name: "Small Modular Reactor ETF", netAssetsValue: 876142.74, grossExpensesValue: 0.75, netExpensesValue: 0.75, distributionRateValue: null, inceptionDate: "Oct 14, 2026", inceptionDateValue: 1791936000000, hierarchyNames: ["Equity", "Thematic", "Disruptive Technology"], distributionFrequency: "Semi-Annually" },
      { ticker: "QYLD", name: "Nasdaq 100 Covered Call ETF", netAssetsValue: null, grossExpensesValue: 0.61, netExpensesValue: 0.6, distributionRateValue: 12.1, inceptionDateValue: null, inceptionDate: "Dec 11, 2013", hierarchyNames: ["Income"], distributionFrequency: "Monthly" },
    ]);
    expect(extractNextFlightText(rows)).toContain('"ticker":"SMRZ"');
    const funds = parseGlobalXLineup(rows);
    expect(funds.map((f) => f.ticker)).toEqual(["SMRZ", "QYLD"]);
    expect(funds[0]).toMatchObject({ category: "Equity / Thematic", managementFee: 0.75, grossExpense: 0.75, netAssets: 876142.74, inceptionDate: "2026-10-14", distributionRate: null, frequency: "Semi-Annually" });
    expect(funds[1]).toMatchObject({ category: "Income", managementFee: 0.6, grossExpense: 0.61, netAssets: null, inceptionDate: "2013-12-11", distributionRate: 12.1 });
  });

  test("fund page (2026-10): panels, prices, returns, distribution cards and history, documents, holdings date", () => {
    const html = flightHtml([
      '1:["$","div",null,{"children":[["$","h3",null,{"children":"Fund Details"}],["$","p",null,{"className":"text-xs","children":"As of Oct 16, 2026"}]]}]',
      `2:[${[li("Ticker", "PAVE"), li("Inception Date", "03/06/17"), li("Net Assets", "$$13.57 billion"), li("Shares Outstanding", "257,030,000"), li("Primary Exchange", "Cboe BZX"), li("CUSIP", "37954Y673"), li("ISIN", "US37954Y6730"), li("30-Day Median Bid-Ask Spread", "-"), li("Distribution Frequency", "Semi-Annually"), li("NAV", "$$52.80"), li("Daily Change", "-$0.40 / -0.75%")].join(",")}]`,
      '3:["$","$Lce",null,{"data":{"asOf":"Oct 16, 2026","latest":{"nav":52.8,"marketPrice":52.81,"premiumDiscountPct":0.0189}}}]',
      '4:["$","$L9e",null,{"data":{"avgAnnualized":[{"cadence":"month-end","asOf":"Sep 30, 2026","columns":[{"key":"ONE_YEAR"},{"key":"TEN_YEAR"}],"rows":[{"label":"Fund NAV","values":["+18.64%","-"]},{"label":"Market Price","values":["+18.60%","-"]},{"label":"Index","values":["+19.00%","-"]}]}],"cumulative":[{"cadence":"month-end","asOf":"Sep 30, 2026","columns":[{"key":"YTD"}],"rows":[{"label":"Fund NAV","values":["+14.60%"]}]},{"cadence":"quarter-end","asOf":"Jun 30, 2026","columns":[{"key":"YTD"}],"rows":[{"label":"Fund NAV","values":["+23.40%"]}]}]}}]',
      `5:${metricCard("30-Day SEC Yield", "0.50%")}`,
      '6:["$","div","distribution-history-metric-card-Distribution Rate-2-1",{"children":["$L7","$L8"]}]',
      '7:["$","p",null,{"children":["Distribution Rate",false]}]',
      '8:["$","p",null,{"className":"font-bold","children":"0.00%"}]',
      '9:["$","$Le9",null,{"distributions":[{"exDate":"Dec 30, 2026","recordDate":"Dec 30, 2026","payableDate":"Jan 5, 2027","amount":"-"},{"exDate":"Jun 29, 2026","recordDate":"Jun 29, 2026","payableDate":"Jul 2, 2026","amount":"$$0.10"}]}]',
      // a text row (T + hex byte length) is followed by the next row on the same line
      'a:T5,hellob:["$","$L81",null,{"documents":[{"name":"Summary Prospectus","fileType":"PDF","file":{"url":"//assets.ctfassets.net/x/Summary-Prospectus.pdf"}},{"name":"Proxy Voting","fileType":"","url":"https://www.sec.gov/x"}]}]',
      'c:["$","$Lcd",null,{"ticker":"PAVE","fileName":"PAVE-holdings-Oct-16-2026.csv"}]',
    ]);
    expect(parseGlobalXFundDetails(html)).toMatchObject({ cusip: "37954Y673", isin: "US37954Y6730", inceptionDate: "2017-03-06", netAssets: 13570000000, sharesOutstanding: 257030000, primaryExchange: "Cboe BZX", netAssetValue: 52.8, marketPrice: 52.81, navDailyChangeValue: -0.4, navDailyChangePercent: -0.75, premiumDiscount: 0.0189, bidAskSpread: null, asOfDate: "2026-10-16" });
    expect(parseGlobalXDistributionInfo(html)).toMatchObject({ frequency: "Semi-Annually", secYield: 0.5, distributionRate: null, trailingRate12M: null });
    expect(parseGlobalXDistributionHistory(html, new Date("2026-10-02T00:00:00Z"))).toEqual([{ "Declaration Date": "", "Ex-Div Date": "2026-06-29", "Record Date": "2026-06-29", "Payable Date": "2026-07-02", "Amount ($)": "$0.10" }]);
    expect(parseGlobalXDistributionHistory(html, new Date("2027-02-01T00:00:00Z"))[0]["Amount ($)"]).toBe("");
    const monthly = parseGlobalXPerformanceSection(html, "monthly-performance");
    expect(monthly).toMatchObject({ asOfDate: "2026-09-30", nav: { yr1: 18.64, yr10: null, ytd: 14.6, mo6: null }, market: { ONE_YEAR: 18.6, TEN_YEAR: null }, benchmarkName: "Index" });
    expect(parseGlobalXPerformanceSection(html, "quarterly-performance")).toMatchObject({ asOfDate: "2026-06-30", nav: { ytd: 23.4, yr1: null } });
    expect(parseGlobalXDocuments(html)).toMatchObject({ summaryProspectus: "https://assets.ctfassets.net/x/Summary-Prospectus.pdf", prospectus: null });
    expect(globalxHoldingsCsvUrl("PAVE", html)).toBe("https://assets.globalxetfs.com/funds/holdings/pave_full-holdings_20261016.csv");
  });

  test("distributions: a published 0 rate is null, exact published amounts survive the page's rounding, cadence maps to payments", () => {
    const info = parseGlobalXDistributionInfo(flightHtml([`1:[${metricCard("Distribution Rate", "11.34%")},${metricCard("Trailing 12-Month Distribution (%)", "12.26%")},${metricCard("30-Day SEC Yield", "0.00%")},${metricCard("Distribution Frequency", "Monthly")}]`]));
    expect(info).toMatchObject({ distributionRate: 11.34, trailingRate12M: 12.26, secYield: 0, frequency: "Monthly" });
    expect(parseGlobalXDistributionInfo(flightHtml(['1:{"children":"nothing"}']))).toBeNull();
    const row = (exDate: string, amount: string) => ({ "Declaration Date": "", "Ex-Div Date": exDate, "Record Date": exDate, "Payable Date": exDate, "Amount ($)": amount });
    const kept = keepPublishedAmountPrecision([row("2026-06-29", "$0.16"), row("2026-07-20", "$0.18"), row("2026-08-24", "$0.18")], [row("2026-06-29", "$0.155500"), row("2026-07-20", "$0.170000")]);
    expect(kept.map((r) => r["Amount ($)"])).toEqual(["$0.155500", "$0.18", "$0.18"]);
    expect(keepPublishedAmountPrecision([row("2026-06-29", "$0.16")], null)[0]["Amount ($)"]).toBe("$0.16");
    expect([positiveYieldOrNull(0), positiveYieldOrNull("0"), positiveYieldOrNull(4.2)]).toEqual([null, null, 4.2]);
    expect([paymentsPerYear("Semi-Annually"), paymentsPerYear("semi-annual"), paymentsPerYear("Quarterly"), paymentsPerYear("Monthly")]).toEqual([2, 2, 4, 12]);
  });
});

describe("parsing 2", () => {
  test("holdings CSV: dated seven-column download", () => {
    const csv = `Global X U.S. Infrastructure Development ETF\nFund Holdings Data as of 09/25/2026\n% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n0.02,,CASH,,1.00,"413,416.71","413,416.71"\n3.65,DE,DEERE & CO,2261203,690.46,"714,766.00","493,517,332.36"`;
    const parsed = parseGlobalXHoldingsCsv(csv);
    expect(parsed.asOfDate).toBe("2026-09-25");
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({ Name: "CASH", "Asset Category": "Cash", Weight: "0.02%" });
    expect(parsed.rows[1]).toMatchObject({ Ticker: "DE", Identifier: "2261203", "Market Value": "493,517,332.36" });
  });

  test("holdings CSV: columns are read by header name; a sheet without a Name or weight column or without rows throws", () => {
    const head = "Global X U.S. Infrastructure Development ETF\nFund Holdings Data as of 09/25/2026\n";
    const seven = parseGlobalXHoldingsCsv(`${head}% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n3.65,DE,DEERE & CO,2261203,690.46,"714,766.00","493,517,332.36"\n0.02,,CASH,,1.00,"413,416.71","413,416.71"`);
    const reordered = parseGlobalXHoldingsCsv(`${head}Name,market value ($),Ticker,Shares Held,% OF NET ASSETS,SEDOL,Market Price ($)\nDEERE & CO,"493,517,332.36",DE,"714,766.00",3.65,2261203,690.46\nCASH,"413,416.71",,"413,416.71",0.02,,1.00`);
    expect(reordered).toEqual(seven);
    expect(seven.rows[0]).toEqual({ Name: "DEERE & CO", Ticker: "DE", Identifier: "2261203", Weight: "3.65%", "Market Value": "493,517,332.36", "Shares Held": "714,766.00", "Asset Category": "Equity", Price: "690.46" });
    // the futures funds (BITS, COMD) publish exposure: Market Value comes from Market Value ($), not Exposure Amount ($); a cash row without exposure is left out
    const exposure = parseGlobalXHoldingsCsv(`${head}Exposure (%),Ticker,Name,SEDOL,Price/Unit ($),Units Held,Exposure Amount ($),Market Value ($),Market Value (%)\n39.69,BTCV6 Curncy,CME BITCOIN FUT   OCT26,"",406025.0,22.00,"8,932,550.00","61,250.00",\n,"",CASH,"",1.0,"4,281,652.47",,"4,281,652.47",19.02`);
    expect(exposure.rows).toEqual([{ Name: "CME BITCOIN FUT OCT26", Ticker: "-", Identifier: "", Weight: "39.69%", "Market Value": "61,250.00", "Shares Held": "22.00", "Asset Category": "Future", Price: "406025.0" }]);
    expect(() => parseGlobalXHoldingsCsv(`${head}% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n"The information contained herein may not be reproduced."`)).toThrow(/no holdings rows/);
    expect(() => parseGlobalXHoldingsCsv(`${head}Pct,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n3.65,DE,DEERE & CO,2261203,690.46,1,1`)).toThrow(/no weight \(% of Net Assets\) column/);
    expect(() => parseGlobalXHoldingsCsv(`${head}% of Net Assets,Ticker,Security,SEDOL\n3.65,DE,DEERE & CO,2261203`)).toThrow(/no Name column/);
    expect(() => parseGlobalXHoldingsCsv("")).toThrow(/no header row/);
  });

  test('holdings guard: header-only, renamed weight column, broken weights, a bad weight sum and a halved sheet are rejected', () => {
    const headers = ['Name', 'Ticker', 'Weight'];
    const rows = [{ Name: 'A', Ticker: 'A', Weight: '60%' }, { Name: 'B', Ticker: 'B', Weight: '40%' }];
    expect(holdingsGuard(headers, rows, 2)).toBeNull();
    expect(holdingsGuard(headers, [['A', 'A', '60'], ['B', 'B', '40']], null)).toBeNull();
    expect(holdingsGuard([], [], 0)).toBeNull(); // nothing published before: an empty sheet is honest
    expect(holdingsGuard(headers, [], 505)).toContain('no holdings rows');
    expect(holdingsGuard(['Name', 'Ticker', 'Wt'], rows, 2)).toContain('no weight column');
    expect(holdingsGuard(headers, rows.map((row) => ({ ...row, Weight: '6\u200B0' })), 2)).toContain('numeric weight');
    const allocation = [{ Name: 'Cash&Collateral', Ticker: '-', Weight: '100' }, { Name: 'Equities', Ticker: '-', Weight: '476' }];
    expect(holdingsGuard(headers, allocation, 2)).toContain('outside 50..150');
    expect(holdingsGuard(headers, allocation, 2, ['sum'])).toBeNull();
    expect(holdingsGuard(headers, rows, 5)).toContain('less than half');
  });

  test("urls, tickers, Yahoo adjusted close and display dates", () => {
    expect(globalxFundPageUrl("pave")).toBe("https://www.globalxetfs.com/funds/pave/");
    expect(globalxHoldingsCsvUrl("PAVE")).toBe("https://assets.globalxetfs.com/funds/holdings/pave_full-holdings.csv");
    expect(sanitizeTicker(" pave ")).toBe("PAVE");
    const parsed = parseYahooChart({ chart: { result: [{ timestamp: [1790899200], indicators: { quote: [{ close: [53.46999], volume: [100] }], adjclose: [{ adjclose: [53.461999] }] }, events: { dividends: {} } }] } });
    expect(parsed.history[0].adjClose).toBe(53.46);
    expect(formatGlobalXDate("2026-01-06")).toBe("Jan 06 2026");
  });
});

describe("parsing 3", () => {
  test("holdings CSV tickers (GLOBALX-3): preferreds and bonds lose the issuer's equity ticker, futures are Future with no ticker, U.S. and exchange-qualified listings stay", () => {
    const csv = "Global X U.S. Preferred ETF\nFund Holdings Data as of 10/23/2026\n% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n" + [
      '0.15,PNFP,PNFP 7.68764 PERP,BV6GRK7,25.16,"111,080.00","2,794,906.10"',
      '0.12,GOOGL,GOOGL 6 1/4 05/15/29,BQ7WWQ0,25.30,1,1',
      '0.11,AHL,AHL 5 5/8 PERP,BMHV5V5,20.00,1,1',
      '0.10,DTE,DTE 4 3/8 12/01/2081,BD0S963,18.04,1,1',
      '0.09,BAC NEW YORK,BAC 4.35225 PERP,B1GH4Y3,20.00,1,1',
      '39.69,BTCV6 Curncy,CME BITCOIN FUT   OCT26,,406025.0,22.00,"61,250.00"',
      '5.00,COF7 Comdty,BRENT CRUDE FUTR JAN27,,70.0,1,1',
      '5.00,S F7 Comdty,SOYBEAN FUTURE JAN27,,10.0,1,1',
      '1.00,NQZ6 Index,NASDAQ 100 E-MINI DEC26,,25000.0,1,1',
      '3.00,ABBV,ABBVIE INC,B92SR70,200.00,1,1',
      '2.00,BRK/B,BERKSHIRE HATHAWAY INC-CL B,2073390,500.00,1,1',
      '1.00,RO SW,ROCHE HOLDING AG-BR,7108918,300.00,1,1',
      '1.00,2330 TT,TAIWAN SEMICONDUCTOR MANUFAC,6889106,30.00,1,1',
      '0.50,,CASH,,1.00,1,1',
      // Q34: Pathward Financial trades as CASH (RSSL), a cash line may carry CASH as its ticker, RYLD lists a CVR and earnouts by Bloomberg id
      '0.06,CASH,PATHWARD FINANCIAL INC,2420316,77.50,1,1',
      '0.20,CASH,US DOLLAR,,1.00,1,1',
      '0.00,2324462D,CARTESIAN THERAPEUTICS INC,BM9HFX3,0.13,1,1',
      '0.00,2200963D,OMNIAB INC - 12.5 EARNOUT,,0.00,1,1',
    ].join("\n");
    const rows = parseGlobalXHoldingsCsv(csv).rows;
    expect(rows.map((row) => [row.Ticker, row["Asset Category"]])).toEqual([
      ["-", "Equity"], ["-", "Equity"], ["-", "Equity"], ["-", "Equity"], ["-", "Equity"],
      ["-", "Future"], ["-", "Future"], ["-", "Future"], ["-", "Future"],
      ["ABBV", "Equity"], ["BRK/B", "Equity"], ["RO SW", "Equity"], ["2330 TT", "Equity"], ["-", "Cash"],
      ["CASH", "Equity"], ["-", "Cash"], ["-", "Equity"], ["-", "Equity"],
    ]);
    // an ETF holding keeps its U.S. ticker even when its name reads like a bill
    expect(globalxHoldingTicker("CLIP", "GLOBAL X 1-3 MONTH T-BILL")).toBe("CLIP");
  });

  test("N-PORT freshness: a report replaces published holdings only when strictly newer; nothing published accepts any report", () => {
    expect(nportIsFresh("2026-06-30", "2026-10-23", 239)).toBe(false); // PFFD published from the 10-23 issuer CSV
    expect(nportIsFresh("2026-10-23", "2026-10-23", 239)).toBe(false);
    expect(nportIsFresh("2026-09-30", "2026-06-30", 100)).toBe(true);
    expect(nportIsFresh("", "2026-03-31", 100)).toBe(false);
    expect(nportIsFresh("2026-06-30", null, 0)).toBe(true);
    expect(nportIsFresh("2026-06-30", null, 100)).toBe(false); // published rows without a date cannot be compared: keep them
  });

  test("dates: month-name and U.S. dates are the same calendar day in every time zone", () => {
    for (const tz of ["Asia/Tokyo", "America/Los_Angeles", "UTC"]) {
      process.env.TZ = tz;
      expect(["Oct 24, 2026", "October 24 2026", "24 Oct 2026", "10/24/2026", "10/24/26", "2026-10-24", "$D2026-10-24T00:00:00.000Z"].map((raw) => toIsoDate(raw))).toEqual(Array(7).fill("2026-10-24"));
      expect([toIsoDate("not a date"), toIsoDate("02/30/2026")]).toEqual(["", ""]);
    }
  });
});

describe("metrics", () => {
  test("a row without metrics gets null numbers, a basis and null performanceAsOf, last in key order", () => {
    const row = withMetricsContract({ ticker: "NEW", holdings: 0 });
    expect(row.metrics.ytd).toBeNull();
    expect(row.metrics.tr10y).toBeNull();
    expect(row.metrics.returnsBasis).toBe(NO_RETURNS_BASIS);
    expect(row.metrics.performanceAsOf).toBeNull();
    expect(Object.keys(row.metrics).slice(-2)).toEqual(["returnsBasis", "performanceAsOf"]);
    expect(row.metrics.dividendYieldBasis).toBeNull();
  });

  test("performanceAsOf is the performance table date, never the NAV date, with a fixed key set", () => {
    const row = withMetricsContract({ nav: { asOfDate: "Sep 25 2026" }, returns: { monthEnd: { asOfDate: "Aug 31 2026" } }, metrics: { ytd: 6.6, returnsBasis: "-", dividendYieldText: "0.89%" } });
    expect(row.metrics.performanceAsOf).toBe("2026-08-31");
    expect(row.metrics.returnsBasis).toBe(OFFICIAL_RETURNS_BASIS);
    expect(Object.keys(row.metrics)).toEqual(["ytd", "tr1y", "tr3y", "tr5y", "tr10y", "cagr3y", "cagr5y", "cagr10y", "siAnn", "dividendYield", "dividendYieldText", "distributionYield", "distributionYieldText", "yield12M", "yield12MText", "secYield", "secYieldText", "dividendYieldBasis", "returnsBasis", "performanceAsOf"]);
    expect([row.metrics.dividendYieldText, row.metrics.secYieldText, row.metrics.yield12M]).toEqual(["0.89%", "—", null]);
  });

  test("dividendYieldBasis is the official distribution rate code exactly when dividendYield is a number, same keys on every row", async () => {
    expect(withMetricsContract({ metrics: { dividendYield: 2.5 } }).metrics.dividendYieldBasis).toBe("official-distribution-rate");
    expect(withMetricsContract({ metrics: { dividendYield: null, dividendYieldBasis: "official-distribution-rate" } }).metrics.dividendYieldBasis).toBeNull();
    const dir = fresh(); installMock(() => [{ ticker: "AAA", name: "Alpha Index ETF" }, { ticker: "BBB", name: "Beta Index ETF", divYield: 0 }, { ticker: "LLM", name: "LLM ETF", pageOk: false }]); quiet();
    await run(dir);
    const rows = Object.fromEntries(index(dir).funds.map((f: any) => [f.ticker, f]));
    expect([rows.AAA.metrics.dividendYield, rows.AAA.metrics.dividendYieldBasis]).toEqual([2.5, "official-distribution-rate"]);
    expect([rows.BBB.metrics.dividendYield, rows.BBB.metrics.dividendYieldBasis]).toEqual([null, null]);
    expect(rows.LLM.dataFile).toBeNull();
    expect(rows.LLM.metrics.dividendYieldBasis).toBeNull();
    const meta = JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8"));
    expect(meta.metrics.dividendYieldBasis).toBe("official-distribution-rate");
    const keys = Object.keys(rows.AAA.metrics);
    expect(Object.keys(rows.BBB.metrics)).toEqual(keys);
    // the seven 52-week keys of the range-52w block, the nine swing keys and the eight dividend keys and the 32 benchmark keys sit between dividendYieldBasis and the returns pair
    expect(Object.keys(rows.LLM.metrics).slice(-59)).toEqual(["dividendYieldBasis", "week52Low", "week52High", "range52w", "range52wClose", "range52wAsOf", "range52wSince", "range52wBasis", "pctFrom52wHigh", "athPrice", "athDate", "athBasis", "pctFromAth", "volatility1y", "sigmaFromMean60d", "high60d", "low60d", "dividendRate", "dividendGrowth", "dividendGrowth3y", "dividendGrowth5y", "dividendStreak", "dividendCut10y", "paymentsPerYear", "payFrequency", "perf1y", "perf3y", "perf5y", "perf10y", "perfSi", "maxDrawdown1y", "maxDrawdown3y", "maxDrawdown5y", "maxDrawdown10y", "vsSpy1y", "vsSpy3y", "vsSpy5y", "vsSpy10y", "beta1ySpy", "corr1ySpy", "upCapture3ySpy", "downCapture3ySpy", "relStrength3mSpy", "stressReturnSpy", "stressBasisSpy", "vsQqq1y", "vsQqq3y", "vsQqq5y", "vsQqq10y", "beta1yQqq", "corr1yQqq", "upCapture3yQqq", "downCapture3yQqq", "relStrength3mQqq", "stressReturnQqq", "stressBasisQqq", "benchmarkAsOf", "returnsBasis", "performanceAsOf"]);
    // a retained row (failed page) keeps the yield together with its code
    installMock(() => [{ ticker: "AAA", name: "Alpha Index ETF", pageOk: false }, { ticker: "BBB", name: "Beta Index ETF", divYield: 0 }]);
    await run(dir);
    const kept = index(dir).funds.find((f: any) => f.ticker === "AAA");
    expect([kept.metrics.dividendYield, kept.metrics.dividendYieldBasis]).toEqual([2.5, "official-distribution-rate"]);
  });

  test("compliant metrics are kept and the contract is idempotent", () => {
    const once = withMetricsContract({ metrics: { ytd: 1, returnsBasis: "custom", performanceAsOf: "2026-07-31" } });
    expect(once.metrics).toMatchObject({ returnsBasis: "custom", performanceAsOf: "2026-07-31" });
    expect(withMetricsContract(once)).toEqual(once);
  });

  test("a fund younger than a horizon publishes no return for it: calendar anniversaries, inclusive (3y from 2023-09-01 is null on 2026-08-31)", async () => {
    const dir = fresh(); quiet();
    installMock(() => [{ ...THREE[0], inception: Date.UTC(2023, 8, 1) }, { ...THREE[1], inception: Date.UTC(2025, 8, 1) }, { ...THREE[2], inception: Date.UTC(2023, 7, 31) }]);
    await run(dir);
    const metrics = Object.fromEntries(index(dir).funds.map((fund: any) => [fund.ticker, fund.metrics]));
    expect([metrics.AAA.tr1y, metrics.AAA.cagr3y, metrics.AAA.tr3y, metrics.AAA.cagr5y, metrics.AAA.siAnn]).toEqual([20, null, null, null, 8]);
    expect([metrics.BBB.ytd, metrics.BBB.tr1y, metrics.BBB.cagr3y, metrics.BBB.siAnn]).toEqual([10, null, null, null]);
    expect([metrics.CCC.cagr3y, metrics.CCC.cagr5y]).toEqual([15, null]);
  });
});

// Offline pipeline helpers: main() against a mocked globalxetfs.com and Yahoo
type MockFund = { ticker: string; name: string; inception?: number; net?: number | null; gross?: number | null; divYield?: number; pageOk?: boolean; yahooOk?: boolean; ten?: number; liquidation?: boolean; csvOk?: boolean };

function lineupPage(funds: MockFund[]): string {
  return lineupRows(funds.map((fund) => ({ ticker: fund.ticker, name: fund.name, netAssetsValue: 1000000000, grossExpensesValue: fund.gross ?? 0.6, netExpensesValue: fund.net === null ? null : (fund.net ?? 0.5), distributionRateValue: null, inceptionDateValue: fund.inception ?? Date.UTC(2015, 2, 6), hierarchyNames: ["Equity", "Thematic"], distributionFrequency: "Semi-Annually" })));
}

function fundPage(fund: MockFund): string {
  const ten = fund.ten === undefined ? "-" : `+${(fund.ten * 100).toFixed(2)}%`;
  return flightHtml([
    '1:["$","div",null,{"children":[["$","h3",null,{"children":"Fund Details"}],["$","p",null,{"className":"text-xs","children":"As of Sep 25, 2026"}]]}]',
    `2:[${[li("CUSIP", "37954Y673"), li("ISIN", "US37954Y6730"), li("Inception Date", "03/06/15"), li("Net Assets", "$$1.00 billion"), li("Shares Outstanding", "1,000,000"), li("Primary Exchange", "Cboe BZX"), li("Distribution Frequency", "Semi-Annually"), li("NAV", "$$10.50")].join(",")}]`,
    `3:["$","$L9e",null,{"data":{"avgAnnualized":[{"cadence":"month-end","asOf":"Aug 31, 2026","columns":[{"key":"ONE_YEAR"},{"key":"THREE_YEAR"},{"key":"FIVE_YEAR"},{"key":"TEN_YEAR"},{"key":"SINCE_INCEPTION"}],"rows":[{"label":"Fund NAV","values":["+20.00%","+15.00%","+10.00%",${JSON.stringify(ten)},"+8.00%"]}]}],"cumulative":[{"cadence":"month-end","asOf":"Aug 31, 2026","columns":[{"key":"YTD"}],"rows":[{"label":"Fund NAV","values":["+10.00%"]}]}]}}]`,
    `4:[${metricCard("30-Day SEC Yield", "1.50%")},${metricCard("Distribution Rate", `${fund.divYield ?? 2.5}%`)}]`,
    '5:["$","$Le9",null,{"distributions":[{"exDate":"Dec 30, 2999","recordDate":"Dec 30, 2999","payableDate":"Dec 31, 2999","amount":"-"},{"exDate":"Jun 29, 2026","recordDate":"Jun 29, 2026","payableDate":"Jul 7, 2026","amount":"$$0.25"}]}]',
    `6:["$","$Lcd",null,{"ticker":"${fund.ticker}","fileName":"${fund.ticker}-holdings-Sep-25-2026.csv"}]`,
    ...(fund.liquidation ? ['s:{"className":"block text-sea text-2xl mb-6","children":["In Liquidation",["$","sup",null,{"children":"^"}]]}'] : []),
  ]);
}

const HOLDINGS_CSV = 'Fund Holdings Data as of 09/25/2026\n% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n50.00,AAA,AAA CORP,123,10.00,"100.00","1,000.00"\n50.00,BBB,BBB CORP,456,10.00,"100.00","1,000.00"\n';

// the dividends block's request (swingChartUrl: period1=0 and includePrePost=false) also gets one dividend event and the listing date
const DIVIDEND_CHART_URL = /chart\/([A-Z]+)\?period1=0&.*includePrePost=false/;
function yahooJson(close = 10, dividend = false): unknown {
  return { chart: { result: [{ timestamp: [1790380800, 1790467200], indicators: { quote: [{ close: [close, close + 1], volume: [100, 200] }], adjclose: [{ adjclose: [close, close + 1] }] }, events: { dividends: dividend ? { '1790467200': { amount: 0.25, date: 1790467200 } } : {} }, meta: dividend ? { exchangeName: 'PCX', dataGranularity: '1d', firstTradeDate: 1790380800 } : { exchangeName: 'PCX' } }] } };
}

// globalxetfs.com behind the Vercel bot challenge (red since 2026-11-27): HTTP 429 with x-vercel-mitigated: challenge
const challenged = () => new Response('<html>Vercel Security Checkpoint</html>', { status: 429, headers: { 'x-vercel-mitigated': 'challenge' } });

function installMock(funds: () => MockFund[], hooks: { delayMs?: number; failYahoo?: Set<string>; calls?: string[]; challenge?: 'lineup' | string[]; close?: number } = {}) {
  const original = globalThis.fetch;
  const state = { inFlight: 0, peak: 0, calls: hooks.calls ?? ([] as string[]) };
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    state.calls.push(url);
    state.inFlight += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
      if (hooks.delayMs) await new Promise((resolve) => setTimeout(resolve, hooks.delayMs));
      if (url === 'https://www.globalxetfs.com/explore') return hooks.challenge === 'lineup' ? challenged() : new Response(lineupPage(funds()));
      const fundMatch = /globalxetfs\.com\/funds\/([a-z]+)\/?$/.exec(url);
      if (fundMatch && Array.isArray(hooks.challenge) && hooks.challenge.includes(fundMatch[1].toUpperCase())) return challenged();
      if (fundMatch) {
        const fund = funds().find((f) => f.ticker.toLowerCase() === fundMatch[1]);
        if (!fund || fund.pageOk === false) return new Response('blocked', { status: 500 });
        return new Response(fundPage(fund));
      }
      if (url.includes('assets.globalxetfs.com')) {
        const fund = funds().find((f) => url.includes(`/holdings/${f.ticker.toLowerCase()}_full-holdings`));
        if (fund?.csvOk === false) return new Response('<Error>NoSuchKey</Error>', { status: 404 });
        return new Response(HOLDINGS_CSV);
      }
      if (url.includes('finance.yahoo.com')) {
        const ticker = /chart\/([A-Z]+)\?/.exec(url)![1];
        if (hooks.failYahoo?.has(ticker)) return new Response('no', { status: 404 });
        return new Response(JSON.stringify(yahooJson(hooks.close ?? 10, DIVIDEND_CHART_URL.test(url))));
      }
      return new Response('not mocked', { status: 404 });
    } finally {
      state.inFlight -= 1;
    }
  }) as unknown as typeof fetch;
  return { state, restore: () => { globalThis.fetch = original; } };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full); else out[full.slice(dir.length)] = readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

const NPORT_ACCESSION = "0001432353-26-000101";
const NPORT_DOC = "https://www.sec.gov/Archives/edgar/data/1432353/000143235326000101/primary_doc.xml";

/** SEC EDGAR around the Global X mock: fund and company ticker tables, the trust's submissions, AAA's series feed and one N-PORT document. */
function withSec(xml: string) {
  const base = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    let body: string | null = null;
    if (url === "https://www.sec.gov/files/company_tickers_mf.json") body = JSON.stringify({ fields: ["cik", "seriesId", "classId", "symbol"], data: [[1432353, "S000099001", "C000099001", "AAA"], [1432353, "S000099002", "C000099002", "BBB"]] });
    else if (url === "https://www.sec.gov/files/company_tickers.json") body = JSON.stringify({ 0: { ticker: "MRK", title: "Merck & Co., Inc." } });
    else if (url === "https://data.sec.gov/submissions/CIK0001432353.json") body = JSON.stringify({ cik: "1432353", filings: { recent: { form: ["NPORT-P"], accessionNumber: [NPORT_ACCESSION], filingDate: ["2026-10-20"], reportDate: ["2026-09-30"] } } });
    else if (url.includes("browse-edgar") && url.includes("CIK=S000099001")) body = `<feed><entry><content><accession-number>${NPORT_ACCESSION}</accession-number><filing-date>2026-10-20</filing-date><filing-type>NPORT-P</filing-type><filing-href>https://www.sec.gov/Archives/edgar/data/1432353/000143235326000101/${NPORT_ACCESSION}-index.htm</filing-href><period>2026-09-30</period></content></entry></feed>`;
    else if (url === NPORT_DOC) body = xml;
    return body === null ? base(input, init) : new Response(body);
  }) as unknown as typeof fetch;
}

const THREE: MockFund[] = [{ ticker: 'AAA', name: 'Alpha Index ETF' }, { ticker: 'BBB', name: 'Beta Index ETF' }, { ticker: 'CCC', name: 'Gamma Index ETF' }];
const ENV = { USE_SYSTEM_CA: 'false', REQUEST_SLEEP: '0', MAX_RETRIES: '1', CONCURRENCY: '2' };

async function run(dir: string, env: Record<string, string> = {}, options: { deadlineMs?: number } = {}) {
  setFetchTuningForTests(2_000, 1);
  await main({ ...ENV, ...env }, { apiRoot: dir, ...options });
}
const index = (dir: string) => JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
const quiet = () => { console.log = () => {}; };

describe("pipeline", () => {
  test("a full run publishes every fund with one metrics key set, TEN_YEAR and net vs gross TER", async () => {
    const dir = fresh(); installMock(() => THREE.map((f) => ({ ...f, ten: 0.0836 }))); quiet();
    await run(dir);
    const idx = index(dir);
    expect(idx.funds.map((f: any) => f.ticker)).toEqual(["AAA", "BBB", "CCC"]);
    // ranges.json (shared price-ranges block) from the same Yahoo daily chart request: the mock has two closes (10 and 11, 2026-09-26 and 2026-09-27),
    // too short for any window, so every window is null (never a range since listing)
    const ranges = JSON.parse(readFileSync(join(dir, "ranges.json"), "utf8"));
    expect([ranges.windows, ranges.counts, Object.keys(ranges.ranges)]).toEqual([["1W", "1M", "1Q", "6M", "1Y", "2Y", "3Y", "5Y", "10Y"], { symbols: 3 }, ["AAA", "BBB", "CCC"]]);
    expect(ranges.ranges.AAA).toEqual({ asOf: "2026-09-27", close: 11, since: "2026-09-26", low: Array(9).fill(null), high: Array(9).fill(null) });
    const candles = JSON.parse(readFileSync(join(dir, "candles.json"), "utf8"));
    expect([candles.timeframes, candles.counts, Object.keys(candles.candles)]).toEqual([["D", "W", "M", "Q", "Y"], { symbols: 3 }, ["AAA", "BBB", "CCC"]]);
    // the two closes 10 and 11 on Sat 2026-09-26 and Sun 09-27: D has one empty slot, W starts on Monday 09-21, M, Q and Y hold both bars and nothing earlier, ath has no bar before September
    expect(candles.candles.AAA).toEqual({ asOf: "2026-09-27", close: 11, since: "2026-09-26", D: [null, ["2026-09-26", 10, 10, 10], ["2026-09-27", 11, 11, 11]], W: [null, null, ["2026-09-21", 10, 11, 11]], M: [null, null, ["2026-09-01", 10, 11, 11]], Q: [null, null, ["2026-07-01", 10, 11, 11]], Y: [null, null, ["2026-01-01", 10, 11, 11]], ath: [null, null] });
    for (const f of idx.funds) {
      expect(f.dataFile).toBe(`./funds/${f.ticker}/meta.json`);
      expect(existsSync(join(dir, "funds", f.ticker, "meta.json"))).toBe(true);
      expect([f.terValue, f.terGrossValue]).toEqual([0.5, 0.6]);
      expect(Object.keys(f.metrics)).toEqual(Object.keys(idx.funds[0].metrics));
      expect(Object.keys(f.metrics)).toEqual(expect.arrayContaining(["week52Low", "week52High", "range52w", "range52wClose", "range52wAsOf", "range52wSince", "range52wBasis"])); // 52-week keys from its history pages (range-52w block)
      // the swing keys from the Close column of the same pages (shared swing block): ATH and its basis from the first close
      expect(Object.keys(f.metrics).slice(-51, -42)).toEqual(["pctFrom52wHigh", "athPrice", "athDate", "athBasis", "pctFromAth", "volatility1y", "sigmaFromMean60d", "high60d", "low60d"]);
      // the dividend keys from the Yahoo dividend events of one daily chart per updated fund (dividends block, own-request mode): one payment in the last 12 months,
      // no complete year after the listing year, so growth, streak and cut are null (never 0)
      expect(Object.keys(f.metrics).slice(-42, -34)).toEqual(["dividendRate", "dividendGrowth", "dividendGrowth3y", "dividendGrowth5y", "dividendStreak", "dividendCut10y", "paymentsPerYear", "payFrequency"]);
      expect(["dividendRate", "dividendGrowth", "dividendGrowth3y", "dividendGrowth5y", "dividendStreak", "dividendCut10y", "paymentsPerYear", "payFrequency"].map((key) => f.metrics[key])).toEqual([0.25, null, null, null, null, null, 1, null]);
      // the 32 benchmark keys against SPY and QQQ (benchmark block) sit before the returns pair; two mocked bars (the benchmarks answer the same ones):
      // every horizon and the 252-return statistics are null (never 0), the common date is set
      expect(Object.keys(f.metrics).slice(-34, -2)).toEqual(["perf1y", "perf3y", "perf5y", "perf10y", "perfSi", "maxDrawdown1y", "maxDrawdown3y", "maxDrawdown5y", "maxDrawdown10y", "vsSpy1y", "vsSpy3y", "vsSpy5y", "vsSpy10y", "beta1ySpy", "corr1ySpy", "upCapture3ySpy", "downCapture3ySpy", "relStrength3mSpy", "stressReturnSpy", "stressBasisSpy", "vsQqq1y", "vsQqq3y", "vsQqq5y", "vsQqq10y", "beta1yQqq", "corr1yQqq", "upCapture3yQqq", "downCapture3yQqq", "relStrength3mQqq", "stressReturnQqq", "stressBasisQqq", "benchmarkAsOf"]);
      expect([f.metrics.perf1y, f.metrics.perfSi, f.metrics.vsSpy1y, f.metrics.beta1ySpy, f.metrics.relStrength3mQqq, f.metrics.benchmarkAsOf]).toEqual([null, null, null, null, null, "2026-09-27"]);
      expect([typeof f.metrics.athPrice, f.metrics.athBasis]).toEqual(["number", expect.stringMatching(/^daily closes since \d{4}-\d{2}-\d{2}$/)]);
      expect(f.metrics.returnsBasis.length).toBeGreaterThan(0);
    }
    expect(idx.funds[0].metrics.cagr10y).toBe(8.36);
    const meta = JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8"));
    expect(meta.distributions.paymentsPerYear).toBe(2);
    expect(meta.distributions.rows.map((r: any) => r["Ex-Div Date"])).toEqual(["2026-06-29"]);
    expect(readdirSync(dir, { recursive: true } as any).some((name: any) => String(name).includes(".tmp-"))).toBe(false);
  });

  test("console output: config with TICKERS=all, one catalog line, fund lines, two done lines from the reporter", async () => {
    const dir = fresh(); installMock(() => THREE);
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(...String(line).split("\n")); };
    await run(dir);
    expect(lines).toContain("               TICKERS=all");
    expect(lines.filter((line) => line.startsWith("[ catalog   ] "))).toEqual(["[ catalog   ] 3 Global X ETFs (globalxetfs.com Explore Our ETFs table)"]);
    expect(lines.some((line) => line === "")).toBe(false);
    expect(lines.filter((line) => /^\[ +\d+\/3 +\] /.test(line))).toHaveLength(3);
    expect(lines.at(-2)).toMatch(/^\[ done {6}\] 3 funds: 3 updated, 0 unchanged, 0 kept, 0 skipped, 0 failed in \d+\.\ds$/);
    expect(lines.at(-1)).toBe("[ done      ] counts: 3 funds / 6 holdings rows / 6 history rows");
    lines.length = 0;
    await run(dir);
    expect(lines.at(-2)).toMatch(/ 3 funds: 0 updated, 3 unchanged, /);
  });

  test("a second identical run writes nothing, even generatedAt", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // generatedAt has second resolution
    await run(dir);
    expect(snapshot(dir)).toEqual(first);
  });

  test("two runs on the same source data write zero changes even when Yahoo adjusted closes jitter across a cent boundary", async () => {
    // Yahoo float32 noise seen live: AAM SPDV 2024-11-12 came back as 31.544998 and 31.545001 a minute apart
    const dir = fresh(); installMock(() => THREE);
    const base = globalThis.fetch;
    const jittered = (adjclose: number[]) => {
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        if (!String(input).includes("finance.yahoo.com")) return base(input, init);
        const payload = yahooJson() as any;
        payload.chart.result[0].indicators.adjclose = [{ adjclose }];
        return new Response(JSON.stringify(payload));
      }) as unknown as typeof fetch;
    };
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    jittered([9.915001, 10.984999]);
    await run(dir);
    const first = snapshot(dir);
    expect(JSON.parse(first["/funds/AAA/history/001.json"]).rows.map((r: any) => r["Adj Close"])).toEqual(["10.98", "9.92"]);
    jittered([9.914998, 10.985002]);
    lines.length = 0;
    await run(dir);
    expect(snapshot(dir)).toEqual(first);
    expect(lines.some((line) => / 3 funds: 0 updated, 3 unchanged, /.test(line))).toBe(true);
    // a real change beyond the noise is still written
    jittered([9.9, 10.97]);
    await run(dir);
    expect(JSON.parse(readFileSync(join(dir, "funds", "AAA", "history", "001.json"), "utf8")).rows.map((r: any) => r["Adj Close"])).toEqual(["10.97", "9.90"]);
  });

  test("a one-ticker run keeps every row and leaves other funds untouched; unknown ticker is an error", async () => {
    const dir = fresh(); const calls: string[] = []; installMock(() => THREE, { calls }); quiet();
    await run(dir);
    const before = snapshot(dir);
    calls.length = 0;
    await run(dir, { TICKERS: "BBB" });
    // the dividends block asks Yahoo for the daily chart of the updated fund only (own-request mode); the benchmark block adds exactly the SPY and the QQQ chart, no request per fund
    expect(calls.filter((url) => DIVIDEND_CHART_URL.test(url)).map((url) => DIVIDEND_CHART_URL.exec(url)![1]).sort()).toEqual(["BBB", "QQQ", "SPY"]);
    expect(index(dir).funds).toHaveLength(3);
    const after = snapshot(dir);
    for (const key of Object.keys(before)) if (!key.includes("/BBB/") && !key.endsWith("index.json")) expect(after[key]).toBe(before[key]);
    await expect(run(dir, { TICKERS: "ZZZ" })).rejects.toThrow(/not in the Global X lineup/);
  });
});

describe("pipeline 2", () => {
  test("a failed fund page keeps the fund with dataFile null and a full null metrics object", async () => {
    const dir = fresh(); installMock(() => [...THREE, { ticker: "LLM", name: "LLM ETF", pageOk: false }]); quiet();
    writeFileSync(join(dir, "index.json"), JSON.stringify({ generatedAt: "x", source: {}, counts: {}, funds: [{ ticker: "OLD", name: "Old ETF", dataFile: "./funds/OLD/meta.json", holdings: 0, history: 0 }] }));
    await run(dir);
    const rows = Object.fromEntries(index(dir).funds.map((f: any) => [f.ticker, f]));
    expect(rows.LLM.dataFile).toBeNull();
    expect(rows.OLD.dataFile).toBeNull();
    for (const key of ["ytd", "tr1y", "tr10y", "siAnn", "dividendYield", "secYield"]) expect(rows.LLM.metrics[key]).toBeNull();
    expect(rows.LLM.metrics.returnsBasis.length).toBeGreaterThan(0);
    expect(rows.AAA.dataFile).toBe("./funds/AAA/meta.json");
  });

  test("a failed Yahoo source keeps the published history, never an empty one", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const history = readFileSync(join(dir, "funds", "AAA", "history", "001.json"), "utf8");
    installMock(() => THREE, { failYahoo: new Set(["AAA"]) });
    await run(dir);
    expect(readFileSync(join(dir, "funds", "AAA", "history", "001.json"), "utf8")).toBe(history);
    expect(index(dir).funds[0].history).toBe(2);
  });

  test("a fund in liquidation without a holdings CSV keeps its published holdings and still updates; any other fund still fails", async () => {
    expect(isGlobalXFundInLiquidation('<span class="block text-sea text-2xl mb-6">In Liquidation<sup>^</sup></span>')).toBe(true);
    expect(isGlobalXFundInLiquidation(fundPage({ ticker: "AAA", name: "Alpha Index ETF", liquidation: true }))).toBe(true);
    expect(isGlobalXFundInLiquidation(fundPage({ ticker: "AAA", name: "Alpha Index ETF" }))).toBe(false);
    expect(isGlobalXFundInLiquidation("<p>the fund is not in liquidation</p>")).toBe(false);
    // every 2026-10 page ships the label dictionary and the notice template; only a rendered notice counts
    expect(isGlobalXFundInLiquidation(flightHtml(['0:{"liquidation.planned":"In Liquidation^","liquidation.designated":"The Fund will liquidate on or about {__date__}"}']))).toBe(false);
    expect(isGlobalXFundInLiquidation(flightHtml(['1:["$","p",null,{"children":"The Fund will liquidate on or about Nov 20, 2026"}]']))).toBe(true);
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const holdings = readFileSync(join(dir, "funds", "AAA", "holdings", "001.json"), "utf8");
    const liquidating = () => [{ ...THREE[0], liquidation: true, csvOk: false }, { ...THREE[1], csvOk: false }, THREE[2]];
    installMock(liquidating);
    await run(dir);
    expect(readFileSync(join(dir, "funds", "AAA", "holdings", "001.json"), "utf8")).toBe(holdings);
    const meta = JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8"));
    expect(meta.holdings).toMatchObject({ totalRows: 2, asOf: "2026-09-25", pages: ["./holdings/001.json"] });
    expect(meta.holdings.sourceKind).toMatch(/; kept: fund in liquidation, no current holdings CSV$/);
    expect(index(dir).funds.find((f: any) => f.ticker === "AAA").holdings).toBe(2);
    const once = snapshot(dir);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await run(dir);
    expect(snapshot(dir)).toEqual(once);
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    await run(dir, { TICKERS: "AAA,BBB" });
    expect(lines.some((line) => /AAA/.test(line) && /unchanged/.test(line))).toBe(true);
    expect(lines.some((line) => /BBB/.test(line) && /failed/.test(line) && /HTTP 404/.test(line))).toBe(true);
  });

  test("fresh holdings that fail the guard keep the fund exactly as published and report it failed", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    const good = globalThis.fetch;
    const headerOnly = 'Fund Holdings Data as of 09/26/2026\n% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n';
    const badSum = HOLDINGS_CSV.replace(/50\.00,/g, "238.00,"); // 476: an allocation summary, not a holdings sheet
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/holdings/aaa_full-holdings")) return new Response(headerOnly);
      if (url.includes("/holdings/bbb_full-holdings")) return new Response(badSum);
      return good(input, init);
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    await run(dir);
    expect(snapshot(dir)).toEqual(first);
    expect(lines.some((line) => /AAA/.test(line) && /failed/.test(line) && /no holdings rows/.test(line))).toBe(true);
    expect(lines.some((line) => /BBB/.test(line) && /failed/.test(line) && /holdings guard: weights add up to 476\.00/.test(line))).toBe(true);
    expect(lines.some((line) => /CCC/.test(line) && /unchanged/.test(line))).toBe(true);
  });

  test("a closed fund is never fetched or reported failed: its files stay as published, its index row says closed, a rerun writes nothing", async () => {
    const entry = { ticker: "AAA", closed: "2026-10-01", source: "https://www.sec.gov/Archives/edgar/data/1/notice.htm" };
    expect(() => closedFund([{ ...entry, closed: "soon" }], "AAA")).toThrow("CLOSED_FUNDS");
    expect(closedFund([entry], "aaa")).toEqual(entry);
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    const calls: string[] = [];
    const lines: string[] = [];
    const badSum = HOLDINGS_CSV.replace(/50\.00,/g, "238.00,"); // the guard would reject these holdings
    const world = (funds: MockFund[]) => {
      installMock(() => funds, { calls });
      const good = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: RequestInit) => (String(input).includes("/holdings/aaa_full-holdings") ? new Response(badSum) : good(input, init))) as unknown as typeof fetch;
    };
    world(THREE);
    CLOSED_FUNDS.push(entry);
    try {
      console.log = (line: unknown) => { lines.push(String(line)); };
      await run(dir, { TICKERS: "AAA" });
      expect(calls.filter((url) => /aaa/i.test(url))).toEqual([]);
      expect(process.exitCode).not.toBe(1);
      expect(lines.some((line) => /^\[ closed {4}\] AAA: /.test(line))).toBe(true);
      expect(lines.some((line) => /failed/.test(line) && !/ 0 failed/.test(line))).toBe(false);
      const closed = snapshot(dir);
      for (const key of Object.keys(first)) if (key !== "/index.json") expect([key, closed[key]]).toEqual([key, first[key]]);
      const rows = index(dir).funds;
      expect(rows.map((row: any) => row.ticker)).toEqual(["AAA", "BBB", "CCC"]);
      expect(rows.find((row: any) => row.ticker === "AAA")).toMatchObject({ status: "closed", closedDate: "2026-10-01", closedSource: entry.source, dataFile: "./funds/AAA/meta.json" });
      expect(rows.filter((row: any) => row.status === "closed")).toHaveLength(1);
      // the lineup drops the closed fund: a full run and a TICKERS run keep its row and write nothing
      world(THREE.slice(1));
      calls.length = 0;
      await run(dir);
      await run(dir, { TICKERS: "AAA" });
      expect(calls.filter((url) => /aaa/i.test(url))).toEqual([]);
      expect(snapshot(dir)).toEqual(closed);
      // on the REMOVED_FUNDS list: a run with TICKERS keeps it, a full run drops its row and files, and the next one does not bring it back
      REMOVED_FUNDS.push("AAA");
      await run(dir, { TICKERS: "BBB" });
      expect(index(dir).funds.map((row: any) => row.ticker)).toEqual(["AAA", "BBB", "CCC"]);
      for (let i = 0; i < 2; i++) {
        world(THREE); // the lineup lists it again
        await run(dir);
        expect(index(dir).funds.map((row: any) => row.ticker)).toEqual(["BBB", "CCC"]);
        expect(Object.keys(snapshot(dir)).filter((path) => path.includes("AAA"))).toEqual([]);
      }
    } finally {
      if (REMOVED_FUNDS.includes("AAA")) REMOVED_FUNDS.splice(REMOVED_FUNDS.indexOf("AAA"), 1);
      CLOSED_FUNDS.splice(CLOSED_FUNDS.indexOf(entry), 1);
    }
  });
});

describe("pipeline 3", () => {
  test("filters exclude funds without a figure and write nothing for them", async () => {
    const dir = fresh();
    installMock(() => [{ ticker: "AAA", name: "Alpha Index ETF", divYield: 3 }, { ticker: "BBB", name: "Beta Index ETF", divYield: 0 }]); quiet();
    await run(dir, { DIVIDEND_YIELD: "1:" });
    expect(existsSync(join(dir, "funds", "AAA", "meta.json"))).toBe(true);
    expect(existsSync(join(dir, "funds", "BBB"))).toBe(false);
    expect(passesDataFilters({ tr10y: null, cagr10y: null }, {}, readConfig({ TOTAL_RETURN_10Y: "0:" }))).toBe(false);
    expect(passesDataFilters({ tr10y: 12, cagr10y: 2 }, {}, readConfig({ TOTAL_RETURN_10Y: "0:" }))).toBe(true);
  });

  test("MAX_FETCHES walks the set and wraps around; a TICKERS run keeps the cursor", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    const done: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const before = snapshot(dir);
      await run(dir, { MAX_FETCHES: "2" });
      const after = snapshot(dir);
      done.push(...["AAA", "BBB", "CCC"].filter((t) => !(`/funds/${t}/meta.json` in before) && `/funds/${t}/meta.json` in after));
    }
    expect([...done].sort()).toEqual(["AAA", "BBB", "CCC"]);
    writeFileSync(join(dir, "update-state.json"), JSON.stringify({ cursor: "CCC" }));
    rmSync(join(dir, "funds", "AAA"), { recursive: true });
    await run(dir, { MAX_FETCHES: "1" });
    expect(existsSync(join(dir, "funds", "AAA", "meta.json"))).toBe(true);
    writeFileSync(join(dir, "update-state.json"), JSON.stringify({ cursor: "BBB" }));
    await run(dir, { TICKERS: "AAA" });
    expect(JSON.parse(readFileSync(join(dir, "update-state.json"), "utf8")).cursor).toBe("BBB");
  });

  test("every selected fund failing is an error; an expired deadline still writes the index", async () => {
    const dir = fresh(); installMock(() => THREE.map((f) => ({ ...f, pageOk: false }))); quiet();
    await expect(run(dir)).rejects.toThrow(/every selected fund failed/);
    const other = fresh(); installMock(() => THREE);
    await run(other, {}, { deadlineMs: -1 });
    expect(index(other).funds).toHaveLength(3);
    expect(index(other).funds.every((f: any) => f.dataFile === null)).toBe(true);
  });
});

describe("pipeline 4", () => {
  test("a new fund no source answered is failed with a catalog-only row and no files; that row is never read back as published data", async () => {
    const dir = fresh(); quiet();
    const lineup = (pageOk: boolean): MockFund[] => [...THREE, { ticker: "NEWF", name: "New Index ETF", pageOk }];
    installMock(() => lineup(false));
    await run(dir);
    const row = (ticker: string) => index(dir).funds.find((f: any) => f.ticker === ticker);
    const catalogOnly = () => {
      expect(row("NEWF")).toMatchObject({ dataFile: null, holdings: 0, history: 0 });
      expect(Object.keys(row("NEWF").metrics)).toEqual(Object.keys(row("AAA").metrics));
      expect(existsSync(join(dir, "funds", "NEWF"))).toBe(false);
    };
    catalogOnly();
    // the next runs read that catalog-only row: fund page down with SKIP_YAHOO, then SKIP_GLOBALX (no published data to keep) - still failed
    const silent: Array<Record<string, string>> = [{ SKIP_YAHOO: "true" }, { SKIP_GLOBALX: "true" }, { SKIP_GLOBALX: "true", SKIP_YAHOO: "true" }];
    for (const env of silent) {
      await expect(run(dir, { TICKERS: "NEWF", ...env })).rejects.toThrow(/every selected fund failed \(1 of 1\)/);
      catalogOnly();
    }
    // an older catalog-only row with placeholders: the first good refresh builds its row from the new meta.json only
    const idx = index(dir);
    idx.funds = idx.funds.map((f: any) => f.ticker === "NEWF" ? { ...f, asOfDate: "—", note: "catalog only" } : f);
    writeFileSync(join(dir, "index.json"), JSON.stringify(idx));
    installMock(() => lineup(true));
    await run(dir, { TICKERS: "NEWF" });
    expect(row("NEWF")).toMatchObject({ dataFile: "./funds/NEWF/meta.json", asOfDate: row("AAA").asOfDate, holdings: 2, history: 2 });
    expect(Object.keys(row("NEWF")).sort()).toEqual(Object.keys(row("AAA")).sort());
  });

  test("EDGAR fallback: a fund without its CSV is rebuilt from its own series' N-PORT when strictly newer; another series' filing or a not newer report keeps the fund as published", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    expect(JSON.parse(first["/funds/AAA/meta.json"]).source.nportDoc).toBeUndefined();
    installMock(() => THREE.map((fund) => ({ ...fund, csvOk: fund.ticker === "CCC" })));
    withSec(nportXml("S000099001", "2026-09-30", [NPORT_MRK, NPORT_FUTURE]));
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    await run(dir, { EDGAR_FALLBACK: "true" });
    const page = JSON.parse(readFileSync(join(dir, "funds", "AAA", "holdings", "001.json"), "utf8"));
    expect(page.rows.map((row: any) => [row.Name, row.Ticker, row.Identifier, row.Weight, row["Market Value"]])).toEqual([["MERCK & CO INC", "MRK", "58933Y105", "60%", "1200"], ["DJIA MINI E-CBOT", "-", "BBG01VKPGXL9", "40%", "800"]]);
    const meta = JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8"));
    expect([meta.holdings.asOf, meta.holdings.source, meta.source.nportDoc, meta.source.holdingsDownload]).toEqual(["2026-09-30", NPORT_DOC, NPORT_DOC, NPORT_DOC]);
    // BBB: SEC's table names series S000099002, the trust's only filing is S000099001's: failed, files as published
    expect(lines.some((line) => /BBB/.test(line) && /failed/.test(line) && /names series S000099001, not S000099002/.test(line))).toBe(true);
    const second = snapshot(dir);
    for (const key of Object.keys(first)) if (key.includes("/BBB/")) expect([key, second[key]]).toEqual([key, first[key]]);
    // the same report period again is not newer than the published holdings: AAA failed, nothing written
    lines.length = 0;
    await run(dir, { EDGAR_FALLBACK: "true", TICKERS: "AAA,CCC" });
    expect(snapshot(dir)).toEqual(second);
    expect(lines.some((line) => /AAA/.test(line) && /failed/.test(line) && /not newer than the published holdings \(2026-09-30\)/.test(line))).toBe(true);
  });

  test("Vercel challenge on the lineup: SKIP_GLOBALX by itself, never retried, holdings kept, Yahoo refreshed, a warning, green; the site answering again is normal mode", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const holdings = readFileSync(join(dir, "funds", "AAA", "holdings", "001.json"), "utf8");
    const history = readFileSync(join(dir, "funds", "AAA", "history", "001.json"), "utf8");
    const lines: string[] = []; console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    const calls: string[] = [];
    installMock(() => THREE, { challenge: "lineup", calls, close: 12 });
    await run(dir, { MAX_RETRIES: "3" });
    expect(lines.filter((l) => l.startsWith("WARNING globalxetfs.com answered the Vercel challenge"))).toEqual([
      "WARNING globalxetfs.com answered the Vercel challenge (Global X home page: HTTP 429, x-vercel-mitigated: challenge): SKIP_GLOBALX for this run, the published Global X figures are kept (newest NAV date 2026-09-25, 3 of 3 funds), a newer NAV is read from the fund pages through r.jina.ai, holdings are read from the newer CSV files of assets.globalxetfs.com, Yahoo prices and history are refreshed; the next run tries the site again",
    ]);
    expect(calls.filter((u) => u.startsWith("https://www.globalxetfs.com"))).toEqual(["https://www.globalxetfs.com/explore"]);
    expect(readFileSync(join(dir, "funds", "AAA", "holdings", "001.json"), "utf8")).toBe(holdings);
    expect(readFileSync(join(dir, "funds", "AAA", "history", "001.json"), "utf8")).not.toBe(history);
    expect(index(dir).funds.map((f: any) => f.ticker)).toEqual(["AAA", "BBB", "CCC"]);
    calls.length = 0; installMock(() => THREE, { calls, close: 12 }); quiet();
    await run(dir);
    expect(calls.some((u) => u.endsWith("/funds/aaa/"))).toBe(true);
    // nothing published yet: nothing to keep, the challenge fails the run as before
    installMock(() => THREE, { challenge: "lineup" });
    await expect(run(fresh())).rejects.toThrow("HTTP 429, x-vercel-mitigated: challenge");
    expect(challengeWarning("x", [])).toContain("newest NAV date unknown, 0 of 0 funds");
  });

  test("Vercel challenge on one fund page: that fund keeps its published figures and gets fresh Yahoo history, the others update, a warning", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const holdings = readFileSync(join(dir, "funds", "BBB", "holdings", "001.json"), "utf8");
    const lines: string[] = []; console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    installMock(() => THREE, { challenge: ["BBB"], close: 12 });
    await run(dir);
    expect(lines).toContain("WARNING globalxetfs.com answered the Vercel challenge for 1 fund page(s) (BBB): their published Global X figures are kept, a newer NAV through r.jina.ai, newer holdings CSV files and Yahoo history refreshed");
    expect(readFileSync(join(dir, "funds", "BBB", "holdings", "001.json"), "utf8")).toBe(holdings);
    expect(index(dir).funds.find((f: any) => f.ticker === "BBB").dataFile).toBe("./funds/BBB/meta.json");
  });

  test("writeIfChanged goes through a temp file and leaves only the target", async () => {
    const dir = fresh();
    expect(await writeIfChanged(join(dir, "a.json"), "{}\n")).toBe("written");
    expect(await writeIfChanged(join(dir, "a.json"), "{}\n")).toBe("unchanged");
    expect(readdirSync(dir).sort()).toEqual(["a.json"]);
  });
});

describe("pipeline 5", () => {
  test("Vercel challenge: a newer holdings CSV replaces the sheet through the guard, NAV stays, SKIP_GLOBALX by hand asks nothing", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const read = (ticker: string, file: string) => readFileSync(join(dir, "funds", ticker, file), "utf8");
    const before = JSON.parse(read("AAA", "meta.json"));
    const rowBefore = index(dir).funds.find((f: any) => f.ticker === "AAA");
    const bbb = read("BBB", "holdings/001.json");
    const day = recentWeekdays()[1]; // today has no file yet
    const [y, m, d] = day.split("-");
    const stamp = day.replace(/-/g, "");
    const calls: string[] = [];
    installMock(() => THREE, { challenge: "lineup", calls, close: 12 });
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("assets.globalxetfs.com")) return base(input, init);
      calls.push(url);
      if (!url.endsWith(`_${stamp}.csv`)) return new Response("<Error/>", { status: 404 });
      const csv = HOLDINGS_CSV.replace("09/25/2026", `${m}/${d}/${y}`).replace("AAA CORP", "NEW CORP");
      // BBB: half a sheet, the guard rejects it
      return new Response(url.includes("/bbb_") ? csv.split("50.00,").join("5.00,") : csv);
    }) as unknown as typeof fetch;
    await run(dir, { SKIP_GLOBALX: "true" });
    expect(calls.filter((u) => u.includes("assets.globalxetfs.com"))).toEqual([]);
    await run(dir);
    const after = JSON.parse(read("AAA", "meta.json"));
    expect(read("AAA", "holdings/001.json")).toContain("NEW CORP");
    expect(after.holdings.asOf).toBe(day);
    expect(after.source.holdingsDownload).toContain(`aaa_full-holdings_${stamp}.csv`);
    expect(after.nav).toEqual(before.nav);
    const row = index(dir).funds.find((f: any) => f.ticker === "AAA");
    expect([row.navValue, row.asOfDate]).toEqual([rowBefore.navValue, rowBefore.asOfDate]);
    expect(read("BBB", "holdings/001.json")).toBe(bbb);
    // the same day again: nothing newer to ask for
    calls.length = 0;
    const second = read("AAA", "meta.json");
    await run(dir);
    expect(calls.some((u) => u.includes(`aaa_full-holdings_${stamp}`))).toBe(false);
    expect(read("AAA", "meta.json")).toBe(second);
  });

  test("a HISTORY_RANGE run after a full run keeps the older history and writes nothing, also with SKIP_GLOBALX (Q25)", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      if (!String(input).includes("finance.yahoo.com")) return base(input, init);
      const payload = yahooJson() as any;
      const result = payload.chart.result[0];
      result.timestamp = result.timestamp.slice(-1);
      result.indicators.quote[0].close = result.indicators.quote[0].close.slice(-1);
      result.indicators.quote[0].volume = result.indicators.quote[0].volume.slice(-1);
      result.indicators.adjclose[0].adjclose = result.indicators.adjclose[0].adjclose.slice(-1);
      return new Response(JSON.stringify(payload));
    }) as unknown as typeof fetch;
    await run(dir, { HISTORY_RANGE: "1y" });
    expect(snapshot(dir)).toEqual(first);
    await run(dir, { HISTORY_RANGE: "1y", SKIP_GLOBALX: "true" });
    expect(snapshot(dir)).toEqual(first);
    // a truncated default-range (`max`) answer never shrinks the history either (Yahoo served 2 bars for Franklin DVAL and USFI on 2026-10-29):
    // one that joins the published days keeps them all, one that does not join keeps the fund as published
    await run(dir);
    expect(snapshot(dir)).toEqual(first);
    const short = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const response = await short(input, init);
      if (!String(input).includes("finance.yahoo.com")) return response;
      const payload = (await response.json()) as any;
      payload.chart.result[0].timestamp = [Math.floor(Date.UTC(2031, 0, 2) / 1000)];
      return new Response(JSON.stringify(payload));
    }) as unknown as typeof fetch;
    await run(dir);
    await run(dir, { SKIP_GLOBALX: "true" }); // history-only run: the fund is kept as published and no longer failed (joinWindowedChart, 2026-12-09)
    expect(JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8")).history.totalRows).toBe(2);
  });

  test("a relaxed guard still keeps numeric published weights from an all-blank N-PORT sheet (Q24)", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const first = snapshot(dir);
    installMock(() => THREE.map((fund) => ({ ...fund, csvOk: fund.ticker !== "AAA" })));
    withSec(nportXml("S000099001", "2026-09-30", [NPORT_MRK, NPORT_FUTURE].map((position) => position.replace(/<pctVal>[^<]*<\/pctVal>/, ""))));
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    HOLDINGS_GUARD_RELAX.AAA = ["numeric", "sum"];
    try {
      await run(dir, { EDGAR_FALLBACK: "true", TICKERS: "AAA,BBB" });
    } finally {
      delete HOLDINGS_GUARD_RELAX.AAA;
    }
    expect(snapshot(dir)).toEqual(first);
    expect(lines.some((line) => /AAA/.test(line) && /failed/.test(line) && /no row has a numeric weight, the published sheet had 2/.test(line))).toBe(true);
    expect(holdingsWeightCount(["Name", "Weight"], [["A", "-"], ["B", "2%"]])).toBe(1);
  });

  test("TICKERS outside the live lineup stops the run before any fund request; a stale catalog-only row is dropped (Q27)", async () => {
    const dir = fresh(); const calls: string[] = []; installMock(() => THREE, { calls }); quiet();
    await run(dir);
    const idx = index(dir);
    idx.funds.push({ ticker: "NOPE", name: "Nope ETF", dataFile: null, holdings: 0, history: 0 });
    writeFileSync(join(dir, "index.json"), JSON.stringify(idx));
    const before = snapshot(dir);
    calls.length = 0;
    await expect(run(dir, { TICKERS: "NOPE" })).rejects.toThrow("TICKERS: NOPE not in the Global X lineup or published feed; nothing was fetched or written");
    expect(calls).toEqual(["https://www.globalxetfs.com/explore"]);
    expect(snapshot(dir)).toEqual(before);
    await run(dir);
    expect(index(dir).funds.map((fund: any) => fund.ticker)).toEqual(["AAA", "BBB", "CCC"]);
  });

  test("NEW FUNDS announces a fund on its first successful publish, a failed new fund as not published yet (Q28)", async () => {
    const dir = fresh(); quiet();
    installMock(() => [THREE[0]]);
    await run(dir);
    const summary = join(fresh(), "summary.md");
    process.env.GITHUB_STEP_SUMMARY = summary;
    const lines: string[] = [];
    console.log = (line: unknown) => { if (/^NEW FUNDS/.test(String(line))) lines.push(String(line)); };
    installMock(() => [THREE[0], THREE[1], { ...THREE[2], pageOk: false }]);
    await run(dir);
    expect(lines).toEqual(["NEW FUNDS: BBB", "NEW FUNDS (not published yet): CCC"]);
    expect(readFileSync(summary, "utf8")).toContain("### NEW FUNDS\n\nNEW FUNDS: BBB\nNEW FUNDS (not published yet): CCC\n");
    lines.length = 0;
    await run(dir);
    expect(lines).toEqual([]);
    installMock(() => THREE);
    await run(dir);
    expect(lines).toEqual(["NEW FUNDS: CCC"]);
  });

  test("a chart that does not join is asked once more from the last published day minus 10 days: not joined twice keeps the history and updates the fund", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir, { TICKERS: "AAA" });
    const history = () => Object.fromEntries(Object.entries(snapshot(dir)).filter(([file]) => file.startsWith("/funds/AAA/history/")));
    const published = history();
    const meta = readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8");
    const last = 1790467200; // the last published day (Sep 27 2026) of the default chart: closes 10 and 11
    const chart = (timestamps: number[]) => {
      const close = timestamps.map((ts) => (ts === last ? 11 : 10));
      return new Response(JSON.stringify({ chart: { result: [{ timestamp: timestamps, indicators: { quote: [{ close, volume: close.map(() => 100) }], adjclose: [{ adjclose: close }] }, events: {}, meta: { exchangeName: "PCX" } }] } }));
    };
    let retry: number[] | null = null;
    const chartUrls: string[] = [];
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (/globalxetfs\.com\/funds\/aaa\/?$/.test(url)) return new Response((await (await base(input, init)).text()).replace("$$10.50", "$$10.75"));
      if (!url.includes("finance.yahoo.com/v8/finance/chart/AAA?") || url.includes("includePrePost=false")) return base(input, init);
      chartUrls.push(url);
      return chart(url.includes("period1=0&") ? [last + 13 * 86_400] : retry ?? [last + 13 * 86_400]);
    }) as unknown as typeof fetch;
    const warned: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
    try {
      // no overlap twice (Yahoo serves one bar of Oct 10): the history stays byte for byte, the new NAV is published, not failed
      await run(dir, { TICKERS: "AAA" });
      expect(history()).toEqual(published);
      expect(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8")).not.toBe(meta);
      expect(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8")).toContain("10.75");
      expect(chartUrls.some((url) => url.includes(`period1=${last - 10 * 86_400}&`))).toBe(true); // Sep 27 minus 10 days
      expect(warned.filter((line) => line.startsWith("[ chart     ] AAA:"))).toHaveLength(1);
      expect(warned[warned.length - 1]).toContain("kept the published history");
      expect(process.exitCode ?? 0).toBe(0);

      // the request from Sep 17 overlaps the published days: joined, the history grows
      retry = [last - 86_400, last, last + 13 * 86_400];
      await run(dir, { TICKERS: "AAA" });
      expect(JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8")).history.totalRows).toBe(3);
      expect(warned[warned.length - 1]).toContain("joined it");
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      console.warn = realWarn;
    }
  });
});

describe("network", () => {
  const cfg = () => readConfig({ MAX_RETRIES: "2", REQUEST_SLEEP: "0" });
  // answers only through the abort signal; without a signal it would "succeed" late, so a missing timeout fails the test
  const never = (init: any) => new Promise((ok, fail) => {
    if (!init?.signal) setTimeout(() => ok(new Response("late")), 300);
    else init.signal.addEventListener("abort", () => fail(init.signal.reason));
  });

  test("a request that never answers is aborted and retried, covering the body too", async () => {
    setFetchTuningForTests(40, 1);
    let calls = 0;
    globalThis.fetch = ((_url: any, init: any) => { calls += 1; return never(init) as Promise<Response>; }) as unknown as typeof fetch;
    await expect(fetchWithRetry("https://x.test/", {}, cfg(), "hang")).rejects.toThrow();
    expect(calls).toBe(3);
    calls = 0;
    globalThis.fetch = ((_url: any, init: any) => { calls += 1; return Promise.resolve({ ok: true, text: () => never(init) }); }) as unknown as typeof fetch;
    await expect(fetchWithRetry("https://x.test/", {}, cfg(), "body", (r) => r.text())).rejects.toThrow();
    expect(calls).toBe(3);
  });

  test("a 404 is final, a 503 is retried a bounded number of times", async () => {
    setFetchTuningForTests(1000, 1);
    for (const [status, message, expected] of [[404, "HTTP 404", 1], [503, "HTTP 503", 3]] as const) {
      let calls = 0;
      globalThis.fetch = (async () => { calls += 1; return new Response("x", { status }); }) as unknown as typeof fetch;
      await expect(fetchWithRetry("https://x.test/", {}, cfg(), "t")).rejects.toThrow(message);
      expect(calls).toBe(expected);
    }
  });

  test("in-flight peak is 1 at CONCURRENCY=1 and above 1 at CONCURRENCY=3", async () => {
    quiet();
    const one = installMock(() => THREE, { delayMs: 15 });
    await run(fresh(), { CONCURRENCY: "1" });
    expect(one.state.peak).toBe(1);
    const three = installMock(() => THREE, { delayMs: 15 });
    await run(fresh(), { CONCURRENCY: "3" });
    expect(three.state.peak).toBeGreaterThanOrEqual(2);
  });

  test("HISTORY_RANGE sends explicit period1/period2: max from 0, Ny a real window without range", () => {
    const now = Date.parse("2026-10-02T00:00:00Z");
    const all = new URL(yahooChartUrl("SIL", "max", now));
    expect([all.searchParams.get("period1"), all.searchParams.get("period2")]).toEqual(["0", String(now / 1000)]);
    const five = new URL(yahooChartUrl("SIL", "5y", now));
    const p1 = Number(five.searchParams.get("period1"));
    expect(p1).toBeGreaterThan(0);
    expect(five.searchParams.has("range")).toBe(false);
    expect(five.searchParams.get("period2")).toBe(String(now / 1000));
    expect(Math.round((now / 1000 - p1) / 86_400 / 365.25)).toBe(5);
  });
});

// the markdown of r.jina.ai: some answers print a row on one line, some put the value on the next one
const rendered = (ticker: string, day: string, wrap = false) => {
  const row = (label: string, value: string) => `*   ${label}${wrap ? "\n\n" : " "}${value}  `;
  return [`Title: Fund ETF | ${ticker}`, "", "Markdown Content:", "### Fund Details", "", `As of ${day}`, "", row("Ticker", ticker), row("Total Expense Ratio", "0.47%"), row("Net Assets", "$13.25 billion"),
    row("Shares Outstanding", "248,000,000"), row("30-Day Median Bid-Ask Spread", "0.02%"), row("Distribution Frequency", "Monthly"), "", "[View Distribution History](https://x)", "", "### ETF Prices", "", `As of ${day}`, "",
    row("NAV", "$53.44"), row("Daily Change", "-$0.23 / -0.43%"), row("Market Price", "$53.46"), row("Daily Change", "$0.24 / 0.45%"), "", "## Performance", "", "#### Latest Premium / Discount", "", `As of ${day}`, "",
    row("NAV", "$53.44"), row("Premium / (Discount)", "$0.02"), row("Premium / Discount", "0.030%"), "", "#### Current View", ""].join("\n");
};
const CHECKPOINT = "Title: Vercel Security Checkpoint\n\nMarkdown Content:\nVercel Security Checkpoint";

describe("NAV through r.jina.ai (Q31)", () => {
  test("the rendered page: both layouts read the same, a checkpoint, another fund, mixed days or no price are refused", () => {
    const page = parseProxyFundPage(rendered("PAVE", "Dec 24, 2026"), "PAVE");
    expect(page).toEqual({ asOf: "2026-12-24", nav: 53.44, navChange: "$-0.23 (-0.43%)", marketPrice: 53.46, marketPriceChange: "$0.24 (0.45%)", premiumDiscount: 0.03, netAssets: 13_250_000_000, sharesOutstanding: 248_000_000, bidAskSpread: 0.02 });
    expect(parseProxyFundPage(rendered("PAVE", "Dec 24, 2026", true), "PAVE")).toEqual(page);
    expect(() => parseProxyFundPage(CHECKPOINT, "PAVE")).toThrow("Vercel challenge");
    expect(() => parseProxyFundPage(rendered("QYLD", "Dec 24, 2026"), "PAVE")).toThrow("not the page of PAVE");
    expect(() => parseProxyFundPage(rendered("PAVE", "Dec 24, 2026").replace("As of Dec 24", "As of Dec 23"), "PAVE")).toThrow("different days");
    expect(() => parseProxyFundPage(rendered("PAVE", "Dec 24, 2026").replace("NAV $53.44", "NAV -"), "PAVE")).toThrow("no NAV");
  });

  test("the newest NAV day: today only on a weekday evening in New York", () => {
    expect(newestNavDay(new Date("2026-12-22T15:00:00Z"))).toBe("2026-12-21");
    expect(newestNavDay(new Date("2026-12-22T23:00:00Z"))).toBe("2026-12-22");
    expect(newestNavDay(new Date("2026-12-27T15:00:00Z"))).toBe("2026-12-25");
    expect(newestNavDay(new Date("2026-12-28T15:00:00Z"))).toBe("2026-12-25");
  });

  test("a challenged run publishes the newer NAV of the readable funds, keeps the others, names them, and asks nothing more once the NAV is the newest", async () => {
    const dir = fresh(); installMock(() => THREE); quiet();
    await run(dir);
    const row = (ticker: string) => index(dir).funds.find((f: any) => f.ticker === ticker);
    const before = { AAA: row("AAA"), BBB: row("BBB") };
    const day = newestNavDay();
    const text = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
    const asked: string[] = [];
    let failFirst = true;
    const challengedRun = async () => {
      asked.length = 0;
      installMock(() => THREE, { challenge: "lineup" });
      const base = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const match = /^https:\/\/r\.jina\.ai\/https:\/\/www\.globalxetfs\.com\/funds\/([a-z]+)\/$/.exec(String(input));
        if (!match) return base(input, init);
        asked.push(match[1]);
        if (match[1] === "ccc" && failFirst) { failFirst = false; return new Response(CHECKPOINT); }
        return new Response(match[1] === "bbb" ? CHECKPOINT : rendered(match[1].toUpperCase(), text));
      }) as unknown as typeof fetch;
      const lines: string[] = []; console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
      await run(dir);
      return lines;
    };
    const lines = await challengedRun();
    expect(asked.sort()).toEqual(["aaa", "bbb", "bbb", "ccc", "ccc"]);
    expect([row("AAA").navValue, row("AAA").closePriceValue, row("AAA").aum, row("AAA").sharesOutstanding]).toEqual([53.44, 53.46, "$13.25B", 248_000_000]);
    expect(row("AAA").returns).toEqual(before.AAA.returns);
    expect(Object.keys(row("AAA"))).toEqual(Object.keys(before.AAA));
    expect(row("BBB").navValue).toBe(before.BBB.navValue);
    expect(row("BBB").asOfDate).toBe(before.BBB.asOfDate);
    const meta = JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8"));
    expect([meta.nav.value, meta.nav.asOfDate, meta.navValue, meta.asOfDate]).toEqual([53.44, row("AAA").asOfDate, 53.44, row("AAA").asOfDate]);
    expect(meta.source.fundPageRendering).toContain("r.jina.ai");
    expect(lines.some((line) => line.includes("2 fund(s): a newer NAV read") && line.includes("1 fund(s) could not be read"))).toBe(true);
    expect(lines.some((line) => line.includes(`OLD NAV: 1 of 3 funds keep a NAV older than ${day}: BBB 2026-09-25`))).toBe(true);
    const published = snapshot(dir);
    await challengedRun();
    expect(asked).toEqual(["bbb", "bbb"]);
    expect(snapshot(dir)).toEqual(published);
    installMock(() => THREE); quiet();
    await run(dir);
    expect(JSON.parse(readFileSync(join(dir, "funds", "AAA", "meta.json"), "utf8")).source.fundPageRendering).toBeUndefined();
  });

  test("the proxy is not asked again after 6 funds in a row without an answer", async () => {
    const many: MockFund[] = Array.from("ABCDEFGHIJKLMNOP").map((letter) => ({ ticker: letter.repeat(3), name: `${letter} Index ETF` }));
    const dir = fresh(); installMock(() => many); quiet();
    await run(dir);
    const calls: string[] = [];
    installMock(() => many, { challenge: "lineup", calls });
    await run(dir);
    const asked = calls.filter((url) => url.startsWith("https://r.jina.ai/")).length;
    expect(asked).toBeGreaterThanOrEqual(12);
    expect(asked).toBeLessThanOrEqual(20); // the four lanes finish what they have started
  });

  test("the page marks a NAV older than the other funds' or than 3 weekdays, never a closed fund", () => {
    const newest = navDay("Dec 24 2026"), now = Date.parse("2026-12-26T12:00:00Z");
    expect(oldNavText({ asOfDate: "Dec 24 2026" }, newest, now)).toBe("");
    expect(oldNavText({ asOfDate: "Dec 23 2026" }, newest, now)).toContain("other funds have a newer NAV");
    expect(oldNavText({ asOfDate: "Dec 24 2026" }, newest, Date.parse("2026-12-31T12:00:00Z"))).toContain("4 weekdays passed");
    expect(oldNavText({ asOfDate: "Oct 12 2026", status: "closed" }, newest, now)).toBe("");
    expect(oldNavText({ asOfDate: "" }, newest, now)).toBe("");
  });
});
