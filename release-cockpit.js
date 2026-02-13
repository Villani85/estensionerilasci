/* global React ReactDOM chrome */
import {sfConn, apiVersion} from "./inspector.js";
import Toast from "./components/Toast.js";
import AlertBanner from "./components/AlertBanner.js";
import {copyToClipboard} from "./data-load.js";

let h = React.createElement;
if (typeof browser === "undefined") {
  var browser = chrome;
}

/**
 * Logger con export: salva sia in memoria (sessione) sia in localStorage (persistente).
 * Obiettivo: avere log "diagnostici" copiabili/esportabili per debuggare errori di API, query, permessi, ecc.
 */
const LOG_KEY_PREFIX = "rmCockpit_logs_";
const CART_KEY_PREFIX = "rmCockpit_cart_";
const SNAP_KEY_PREFIX = "rmCockpit_snapshot_";

function nowIso() {
  return new Date().toISOString();
}
function safeJson(value) {
  try { return JSON.stringify(value); } catch (e) { return String(value); }
}
function downloadText(filename, text) {
  const blob = new Blob([text], {type: "text/plain;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    document.body.removeChild(a);
  }, 0);
}

class Logger {
  static maxEntries = 1500;

  static load(sfHost) {
    const key = LOG_KEY_PREFIX + sfHost;
    let arr = [];
    try { arr = JSON.parse(localStorage.getItem(key) || "[]"); } catch (e) { arr = []; }
    return arr;
  }

  static save(sfHost, arr) {
    const key = LOG_KEY_PREFIX + sfHost;
    localStorage.setItem(key, JSON.stringify(arr.slice(-Logger.maxEntries)));
  }

  static add(sfHost, level, message, meta = {}) {
    const entry = {
      ts: nowIso(),
      level,
      message,
      meta
    };
    const arr = Logger.load(sfHost);
    arr.push(entry);
    Logger.save(sfHost, arr);
    // Anche in console (utile in sviluppo)
    // eslint-disable-next-line no-console
    console[level === "error" ? "error" : "log"]("[RM-Cockpit]", entry);
    return entry;
  }

  static clear(sfHost) {
    Logger.save(sfHost, []);
  }
}

/**
 * Piccole utility UI
 */
function Badge({variant, children}) {
  const className = variant === "go"
    ? "rc-badge rc-badge--go"
    : variant === "nogo"
      ? "rc-badge rc-badge--nogo"
      : "rc-badge rc-badge--warn";
  return h("span", {className}, children);
}

function formatPct(value) {
  if (value == null || Number.isNaN(value)) return "—";
  return Math.round(value * 100) + "%";
}

function formatDt(value) {
  if (!value) return "—";
  try {
    const d = new Date(value);
    return d.toLocaleString("it-IT");
  } catch (e) {
    return value;
  }
}

/**
 * Regole GO/NO-GO (semplici ma utili):
 * - NO-GO se l’ultimo test run ha fallimenti
 * - NO-GO se l’ultimo deploy ha errori
 * - WARNING se alcune soglie limiti sono "basse"
 */
function evaluateGoNoGo({limits, latestTestRun, latestDeploy}) {
  const reasons = [];
  const warnings = [];

  // Test
  if (!latestTestRun) {
    warnings.push("Nessun test run trovato (o permessi insufficienti).");
  } else {
    const failed = Number(latestTestRun.MethodsFailed || 0);
    const status = String(latestTestRun.Status || "");
    if (failed > 0 || ["Failed", "Aborted", "Error"].includes(status)) {
      reasons.push(`Test: ultimo run = ${status}, falliti = ${failed}.`);
    }
  }

  // Deploy
  if (!latestDeploy) {
    warnings.push("Nessun deploy recente trovato (o permessi insufficienti).");
  } else {
    const status = String(latestDeploy.Status || "");
    const errors = Number(latestDeploy.NumberComponentErrors || latestDeploy.NumberComponentErrors || 0);
    if (["Failed", "Error"].includes(status) || errors > 0) {
      reasons.push(`Deploy: ultimo deploy = ${status}, errori componenti = ${errors}.`);
    }
  }

  // Limits
  if (limits) {
    // Daily API Requests (molto comune)
    if (limits.DailyApiRequests && limits.DailyApiRequests.Max) {
      const max = limits.DailyApiRequests.Max;
      const rem = limits.DailyApiRequests.Remaining;
      const ratio = rem / max;
      if (ratio < 0.05) {
        reasons.push(`Limiti: Daily API Requests quasi esaurite (${rem}/${max}).`);
      } else if (ratio < 0.15) {
        warnings.push(`Limiti: Daily API Requests basse (${rem}/${max}).`);
      }
    }
    // Data storage
    if (limits.DataStorageMB && limits.DataStorageMB.Max) {
      const max = limits.DataStorageMB.Max;
      const rem = limits.DataStorageMB.Remaining;
      const ratio = rem / max;
      if (ratio < 0.05) {
        warnings.push(`Limiti: Data Storage quasi pieno (${rem}MB liberi su ${max}MB).`);
      }
    }
  }

  const decision = reasons.length > 0 ? "NO-GO" : (warnings.length > 0 ? "GO (con warning)" : "GO");
  return {decision, reasons, warnings};
}

/**
 * Mapping minimale per package.xml
 * Nota: è volutamente "essenziale": ti permette di partire subito.
 * Potrai estenderlo con altri tipi e dependency resolver.
 */
const METADATA_TYPES = [
  {label: "Flow", value: "Flow", example: "UpdateQuotePaymentTerm"},
  {label: "Apex Class", value: "ApexClass", example: "MyService"},
  {label: "Apex Trigger", value: "ApexTrigger", example: "AccountTrigger"},
  {label: "Permission Set", value: "PermissionSet", example: "Sales_User"},
  {label: "Custom Object", value: "CustomObject", example: "Invoice__c"},
  {label: "Custom Field", value: "CustomField", example: "Account.MyField__c"},
  {label: "Layout", value: "Layout", example: "Account-Account Layout"},
  {label: "Quick Action", value: "QuickAction", example: "Account.My_Action"},
  {label: "Custom Metadata Type", value: "CustomMetadata", example: "MyType__mdt.MyRecord"}
];

function buildPackageXml(items) {
  const byType = {};
  for (const it of items) {
    if (!it.type || !it.name) continue;
    byType[it.type] = byType[it.type] || new Set();
    byType[it.type].add(it.name);
  }
  const typesXml = Object.keys(byType).sort().map(t => {
    const members = Array.from(byType[t]).sort().map(m => `    <members>${escapeXml(m)}</members>`).join("\n");
    return `  <types>\n${members}\n    <name>${escapeXml(t)}</name>\n  </types>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n${typesXml}\n  <version>${apiVersion}</version>\n</Package>\n`;
}

function escapeXml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

class Model {
  constructor(sfHost) {
    this.sfHost = sfHost;
    this.sfLink = "https://" + sfHost;

    this.spinnerCount = 0;
    this.errorMessages = [];
    this.toasts = [];

    this.preflight = {
      org: null,
      limits: null,
      latestTestRuns: [],
      latestDeploys: [],
      coverage: null
    };

    this.selfTest = {
      running: false,
      results: []
    };

    this.cart = this.loadCart();
    this.snapshot = this.loadSnapshot(); // snapshot di confronto (salvato in locale)

    this.agent = {
      enabled: JSON.parse(localStorage.getItem(this.sfHost + "_rmAgentEnabled") || "false"),
      url: localStorage.getItem(this.sfHost + "_rmAgentUrl") || "http://127.0.0.1:8765"
    };

    this.lastActiveTabUrl = null;

    this.reactCallback = null;
  }

  didUpdate(cb) {
    if (this.reactCallback) this.reactCallback(cb);
  }

  toast(variant, title, message) {
    const id = Math.random().toString(36).slice(2);
    this.toasts.push({id, variant, title, message});
    this.didUpdate();
    setTimeout(() => {
      this.toasts = this.toasts.filter(t => t.id !== id);
      this.didUpdate();
    }, 4500);
  }

  spinFor(actionName, promise, cb) {
    this.spinnerCount++;
    Logger.add(this.sfHost, "log", `START: ${actionName}`);
    promise
      .then(res => {
        this.spinnerCount--;
        Logger.add(this.sfHost, "log", `OK: ${actionName}`);
        cb(res);
        this.didUpdate();
      })
      .catch(err => {
        this.spinnerCount--;
        const msg = (err && err.message) ? err.message : String(err);
        Logger.add(this.sfHost, "error", `ERR: ${actionName}`, {message: msg, detail: err && err.detail ? err.detail : undefined});
        this.errorMessages.push(`Errore ${actionName}: ${msg}`);
        this.toast("error", "Errore", `${actionName}: ${msg}`);
        this.didUpdate();
      })
      .catch(err => {
        // eslint-disable-next-line no-console
        console.log("error handling failed", err);
      });
  }

  async getActiveTabUrl() {
    try {
      const tabs = await new Promise(resolve => chrome.tabs.query({active: true, currentWindow: true}, resolve));
      const url = tabs && tabs[0] ? tabs[0].url : null;
      this.lastActiveTabUrl = url;
      Logger.add(this.sfHost, "log", "ActiveTab URL rilevata", {url});
      this.didUpdate();
      return url;
    } catch (e) {
      Logger.add(this.sfHost, "error", "Impossibile leggere l'URL della tab attiva (permessi?)", {error: String(e)});
      this.toast("warning", "Permesso mancante", "Non riesco a leggere l'URL della tab attiva. Verifica i permessi dell’estensione.");
      return null;
    }
  }

  loadCart() {
    const key = CART_KEY_PREFIX + this.sfHost;
    try { return JSON.parse(localStorage.getItem(key) || "[]"); } catch (e) { return []; }
  }
  saveCart() {
    const key = CART_KEY_PREFIX + this.sfHost;
    localStorage.setItem(key, JSON.stringify(this.cart));
  }
  addToCart(item) {
    const normalized = {
      id: Math.random().toString(36).slice(2),
      type: item.type || "",
      name: item.name || "",
      note: item.note || "",
      sourceUrl: item.sourceUrl || this.lastActiveTabUrl || "",
      addedAt: nowIso()
    };
    this.cart.unshift(normalized);
    this.saveCart();
    Logger.add(this.sfHost, "log", "Aggiunto al carrello release", normalized);
    this.toast("success", "Aggiunto", `${normalized.type}: ${normalized.name}`);
    this.didUpdate();
  }
  removeFromCart(id) {
    this.cart = this.cart.filter(x => x.id !== id);
    this.saveCart();
    Logger.add(this.sfHost, "log", "Rimosso dal carrello release", {id});
    this.didUpdate();
  }
  clearCart() {
    this.cart = [];
    this.saveCart();
    Logger.add(this.sfHost, "log", "Carrello release svuotato");
    this.didUpdate();
  }

  loadSnapshot() {
    const key = SNAP_KEY_PREFIX + this.sfHost;
    try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; }
  }
  saveSnapshot(snapshot) {
    const key = SNAP_KEY_PREFIX + this.sfHost;
    localStorage.setItem(key, JSON.stringify(snapshot));
    this.snapshot = snapshot;
    Logger.add(this.sfHost, "log", "Snapshot salvato", {createdAt: snapshot.createdAt, sourceOrg: snapshot.sfHost});
    this.toast("success", "Snapshot", "Snapshot salvato. Ora puoi aprire un'altra org e confrontare.");
    this.didUpdate();
  }
  clearSnapshot() {
    const key = SNAP_KEY_PREFIX + this.sfHost;
    localStorage.removeItem(key);
    this.snapshot = null;
    Logger.add(this.sfHost, "log", "Snapshot rimosso");
    this.didUpdate();
  }

  startLoading() {
    // Org basic info
    const orgPromise = sfConn.rest(`/services/data/v${apiVersion}/query/?q=` + encodeURIComponent("SELECT Id, Name, IsSandbox, InstanceName, TrialExpirationDate FROM Organization LIMIT 1"));
    this.spinFor("Org Info", orgPromise, res => {
      this.preflight.org = res.records && res.records[0] ? res.records[0] : null;
    });

    // Limits
    const limitsPromise = sfConn.rest(`/services/data/v${apiVersion}/limits`);
    this.spinFor("Org Limits", limitsPromise, res => {
      this.preflight.limits = res;
    });

    // Latest test runs (Tooling)
    const soqlTests = "SELECT Id, Status, MethodsFailed, MethodsCompleted, MethodsEnqueued, StartTime, EndTime, CreatedDate FROM ApexTestRunResult ORDER BY CreatedDate DESC LIMIT 10";
    const testPromise = sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent(soqlTests));
    this.spinFor("Ultimi Test Run", testPromise, res => {
      this.preflight.latestTestRuns = res.records || [];
    });

    // Latest deploys (Tooling)
    const soqlDeploy = "SELECT Id, Status, CreatedDate, CompletedDate, NumberComponentsDeployed, NumberComponentErrors, ErrorMessage, StateDetail FROM DeployRequest ORDER BY CreatedDate DESC LIMIT 10";
    const deployPromise = sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent(soqlDeploy));
    this.spinFor("Ultimi Deploy", deployPromise, res => {
      this.preflight.latestDeploys = res.records || [];
    });

    // Org wide coverage (Tooling) - se disponibile
    const covPromise = sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent("SELECT PercentCovered FROM ApexOrgWideCoverage"));
    this.spinFor("Coverage Org-wide (se disponibile)", covPromise, res => {
      this.preflight.coverage = (res.records && res.records[0]) ? res.records[0].PercentCovered : null;
    });
  }

  computeDecision() {
    const latestTestRun = this.preflight.latestTestRuns && this.preflight.latestTestRuns[0] ? this.preflight.latestTestRuns[0] : null;
    const latestDeploy = this.preflight.latestDeploys && this.preflight.latestDeploys[0] ? this.preflight.latestDeploys[0] : null;
    return evaluateGoNoGo({limits: this.preflight.limits, latestTestRun, latestDeploy});
  }

  exportLogs() {
    const logs = Logger.load(this.sfHost);
    const file = `rm-cockpit-log-${this.sfHost}-${new Date().toISOString().replaceAll(":", "-")}.json`;
    downloadText(file, JSON.stringify(logs, null, 2));
    this.toast("success", "Log esportati", file);
  }

  exportPacket() {
    const packet = {
      createdAt: nowIso(),
      sfHost: this.sfHost,
      org: this.preflight.org,
      cart: this.cart,
      packageXml: buildPackageXml(this.cart.map(({type, name}) => ({type, name})))
    };
    const file = `release-packet-${this.sfHost}-${new Date().toISOString().replaceAll(":", "-")}.json`;
    downloadText(file, JSON.stringify(packet, null, 2));
    this.toast("success", "Packet esportato", file);
  }

  exportPackageXml() {
    const xml = buildPackageXml(this.cart.map(({type, name}) => ({type, name})));
    const file = `package-${this.sfHost}-${new Date().toISOString().replaceAll(":", "-")}.xml`;
    downloadText(file, xml);
    this.toast("success", "package.xml esportato", file);
  }

  copyPackageXml() {
    const xml = buildPackageXml(this.cart.map(({type, name}) => ({type, name})));
    copyToClipboard(xml);
    this.toast("success", "Copiato", "package.xml copiato in clipboard");
  }

  /**
   * Snapshot “drift” (base): salva fingerprint di alcuni elementi critici.
   * NOTE: non è un diff universale di tutto Salesforce: è un “radar” per le cose che rompono più spesso.
   */
  createSnapshot() {
    const snapshot = {
      createdAt: nowIso(),
      sfHost: this.sfHost,
      org: this.preflight.org,
      flows: [],
      permsets: [],
      namedCredentials: [],
      notes: "Snapshot base: Flow attivi, Permission Set, Named Credential. Estendibile."
    };

    const flowQ = "SELECT FlowDefinitionView.ApiName, VersionNumber, LastModifiedDate, Status FROM FlowVersionView WHERE Status = 'Active' ORDER BY FlowDefinitionView.ApiName LIMIT 2000";
    const permQ = "SELECT Name, Label, LastModifiedDate FROM PermissionSet ORDER BY LastModifiedDate DESC LIMIT 2000";
    const namedCredQ = "SELECT DeveloperName, MasterLabel, LastModifiedDate FROM NamedCredential ORDER BY LastModifiedDate DESC LIMIT 2000";

    this.spinFor("Snapshot: Flow attivi", sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent(flowQ)), res => {
      snapshot.flows = (res.records || []).map(r => ({apiName: r.FlowDefinitionView?.ApiName || r.FlowDefinitionView && r.FlowDefinitionView.ApiName, version: r.VersionNumber, lastModifiedDate: r.LastModifiedDate}));
      this.didUpdate();
    });
    this.spinFor("Snapshot: Permission Set", sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent(permQ)), res => {
      snapshot.permsets = (res.records || []).map(r => ({name: r.Name, label: r.Label, lastModifiedDate: r.LastModifiedDate}));
      this.didUpdate();
    });
    this.spinFor("Snapshot: Named Credential (se disponibile)", sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent(namedCredQ)), res => {
      snapshot.namedCredentials = (res.records || []).map(r => ({devName: r.DeveloperName, label: r.MasterLabel, lastModifiedDate: r.LastModifiedDate}));
      this.didUpdate();
    });

    // Salva a fine giro (anche se qualche query fallisce, salviamo ciò che abbiamo).
    setTimeout(() => {
      this.saveSnapshot(snapshot);
    }, 1500);
  }

  compareWithSnapshot() {
    const snap = this.snapshot;
    if (!snap) return {ok: false, message: "Nessuno snapshot salvato.", diffs: []};

    const diffs = [];

    // Flows: confronto per apiName -> versione
    const curFlows = new Map();
    // recupera da org corrente (se preflight ha già dei dati? no; qui facciamo query rapida)
    // Per semplicità: confronto usando snapshot contro query live ora.
    return sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent("SELECT FlowDefinitionView.ApiName, VersionNumber, LastModifiedDate, Status FROM FlowVersionView WHERE Status = 'Active' ORDER BY FlowDefinitionView.ApiName LIMIT 2000"))
      .then(res => {
        (res.records || []).forEach(r => {
          const apiName = r.FlowDefinitionView?.ApiName || (r.FlowDefinitionView && r.FlowDefinitionView.ApiName);
          curFlows.set(apiName, {version: r.VersionNumber, lastModifiedDate: r.LastModifiedDate});
        });
        const snapFlows = new Map((snap.flows || []).map(f => [f.apiName, f]));
        const allNames = new Set([...curFlows.keys(), ...snapFlows.keys()]);
        for (const name of Array.from(allNames).sort()) {
          const a = snapFlows.get(name);
          const b = curFlows.get(name);
          if (!a) diffs.push({type: "Flow", name, status: "NUOVO in org corrente", a: null, b});
          else if (!b) diffs.push({type: "Flow", name, status: "MANCANTE in org corrente", a, b: null});
          else if (String(a.version) !== String(b.version)) diffs.push({type: "Flow", name, status: "VERSIONE diversa", a, b});
        }
        return {ok: true, message: "Confronto completato (Flow attivi).", diffs};
      })
      .catch(err => {
        const msg = err && err.message ? err.message : String(err);
        Logger.add(this.sfHost, "error", "Drift compare error", {message: msg});
        return {ok: false, message: msg, diffs: []};
      });
  }

  /**
   * Self-test: non “promette” perfezione, ma ti dà controlli ripetibili.
   * Esegue un set di chiamate e verifica che la sessione e le API rispondano.
   */
  runSelfTest() {
    this.selfTest.running = true;
    this.selfTest.results = [];
    this.didUpdate();

    const tests = [
      {name: "Sessione API (Organization query)", run: () => sfConn.rest(`/services/data/v${apiVersion}/query/?q=` + encodeURIComponent("SELECT Id, Name FROM Organization LIMIT 1"))},
      {name: "REST Limits", run: () => sfConn.rest(`/services/data/v${apiVersion}/limits`)},
      {name: "Tooling Query (DeployRequest)", run: () => sfConn.rest(`/services/data/v${apiVersion}/tooling/query/?q=` + encodeURIComponent("SELECT Id, Status FROM DeployRequest ORDER BY CreatedDate DESC LIMIT 1"))}
    ];

    const runOne = async (t) => {
      const started = Date.now();
      try {
        await t.run();
        const ms = Date.now() - started;
        this.selfTest.results.push({name: t.name, ok: true, ms});
        Logger.add(this.sfHost, "log", "SELFTEST OK", {test: t.name, ms});
      } catch (e) {
        const ms = Date.now() - started;
        const msg = e && e.message ? e.message : String(e);
        this.selfTest.results.push({name: t.name, ok: false, ms, message: msg});
        Logger.add(this.sfHost, "error", "SELFTEST FAIL", {test: t.name, ms, message: msg});
      }
      this.didUpdate();
    };

    (async () => {
      for (const t of tests) {
        // eslint-disable-next-line no-await-in-loop
        await runOne(t);
      }
      this.selfTest.running = false;
      this.toast("info", "Self-test completato", "Controlla i risultati nella sezione Pre‑Flight.");
      this.didUpdate();
    })();
  }

  saveAgentSettings(enabled, url) {
    this.agent.enabled = enabled;
    this.agent.url = url;
    localStorage.setItem(this.sfHost + "_rmAgentEnabled", JSON.stringify(enabled));
    localStorage.setItem(this.sfHost + "_rmAgentUrl", url);
    Logger.add(this.sfHost, "log", "Aggiornate impostazioni Agent", {enabled, url});
    this.didUpdate();
  }

  callLocalAgent(endpoint, payload) {
    const baseUrl = this.agent.url?.replace(/\/+$/, "");
    const url = `${baseUrl}${endpoint}`;
    Logger.add(this.sfHost, "log", "Chiamata Agent locale", {url, payloadKeys: Object.keys(payload || {})});

    return fetch(url, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(payload)
    }).then(async (r) => {
      const txt = await r.text();
      let data;
      try { data = JSON.parse(txt); } catch { data = {raw: txt}; }
      if (!r.ok) {
        const msg = data && data.error ? data.error : `HTTP ${r.status}`;
        throw new Error(msg);
      }
      return data;
    });
  }

  /**
   * Predisposizione: invia al tuo agent locale (python) i dati per:
   * - sf retrieve dei componenti
   * - git add/commit/push
   * - (opzionale) creazione PR
   */
  sendRetrieveAndCommitToAgent() {
    if (!this.agent.enabled) {
      this.toast("warning", "Agent disabilitato", "Abilita l’agent locale nella tab 'Agent locale'.");
      return;
    }
    const payload = {
      sfHost: this.sfHost,
      apiVersion,
      cart: this.cart.map(({type, name}) => ({type, name})),
      note: "Richiesta da Release Manager Cockpit",
      createdAt: nowIso()
    };
    this.spinnerCount++;
    this.didUpdate();

    this.callLocalAgent("/api/release/retrieve_and_commit", payload)
      .then(res => {
        this.spinnerCount--;
        Logger.add(this.sfHost, "log", "Agent OK", res);
        this.toast("success", "Agent", "Richiesta inviata. Controlla la console/log dell’agent.");
        this.didUpdate();
      })
      .catch(err => {
        this.spinnerCount--;
        const msg = err && err.message ? err.message : String(err);
        Logger.add(this.sfHost, "error", "Agent FAIL", {message: msg});
        this.toast("error", "Agent non raggiungibile", msg + " (controlla che il servizio sia avviato e CORS abilitato)");
        this.didUpdate();
      });
  }
}

class App extends React.PureComponent {
  constructor(props) {
    super(props);
    const {model} = props;
    this.model = model;
    this.state = {tick: 0, drift: null, addItem: {type: "Flow", name: "", note: ""}};
  }

  componentDidMount() {
    this.model.reactCallback = (cb) => {
      this.setState({tick: this.state.tick + 1}, cb);
    };
    this.model.startLoading();
  }

  render() {
    const m = this.model;
    const decision = m.computeDecision();
    const latestTest = m.preflight.latestTestRuns && m.preflight.latestTestRuns[0] ? m.preflight.latestTestRuns[0] : null;
    const latestDeploy = m.preflight.latestDeploys && m.preflight.latestDeploys[0] ? m.preflight.latestDeploys[0] : null;

    const decisionVariant = decision.decision.startsWith("NO") ? "nogo" : (decision.warnings.length > 0 ? "warn" : "go");

    return h("div", {className: "rc-wrap"},
      h("div", {className: "rc-header"},
        h("div", {className: "rc-title"},
          h("h1", {}, "Release Manager Cockpit"),
          h("div", {className: "rc-sub"},
            "GO/NO‑GO in 60 secondi + pacchetto release + snapshot drift + log esportabili. ",
            h("span", {className: "rc-mono"}, `Org: ${m.sfHost}`)
          ),
          h("div", {className: "rc-pillRow"},
            h("span", {className: "rc-pill"}, `API v${apiVersion}`),
            m.preflight.org && h("span", {className: "rc-pill"}, m.preflight.org.IsSandbox ? "Sandbox" : "Produzione"),
            m.preflight.org?.InstanceName && h("span", {className: "rc-pill"}, `Instance: ${m.preflight.org.InstanceName}`)
          )
        ),
        h("div", {className: "rc-actions"},
          h("button", {className: "slds-button slds-button_neutral", onClick: () => m.startLoading()}, "Aggiorna dati"),
          h("button", {className: "slds-button slds-button_neutral", onClick: () => m.getActiveTabUrl()}, "Leggi URL tab attiva"),
          h("button", {className: "slds-button slds-button_brand", onClick: () => m.exportPacket()}, "Esporta Release Packet"),
        )
      ),

      // Toasts
      m.toasts.map(t => h(Toast, {
        key: t.id,
        variant: t.variant,
        title: t.title,
        message: t.message,
        onClose: () => { m.toasts = m.toasts.filter(x => x.id !== t.id); m.didUpdate(); }
      })),

      // Decision card
      h("article", {className: "slds-card rc-card slds-m-bottom_medium"},
        h("div", {className: "slds-card__header slds-grid slds-grid_align-spread slds-p-around_small"},
          h("div", {className: "slds-media slds-media_center"},
            h("div", {className: "slds-media__body"},
              h("div", {className: "slds-text-title_caps"}, "Decisione"),
              h("div", {style: {display: "flex", alignItems: "center", gap: "10px"}},
                h(Badge, {variant: decisionVariant}, decision.decision),
                decisionVariant !== "go" && h("span", {className: decisionVariant === "nogo" ? "rc-danger" : "rc-warn"},
                  decisionVariant === "nogo" ? "Blocca il rilascio e correggi prima." : "Procedi con attenzione (warning)."
                )
              )
            )
          ),
          h("div", {className: "slds-text-align_right"},
            h("button", {className: "slds-button slds-button_neutral", onClick: () => m.runSelfTest(), disabled: m.selfTest.running},
              m.selfTest.running ? "Self-test in corso…" : "Esegui Self-test"
            )
          )
        ),
        h("div", {className: "slds-card__body slds-p-around_small"},
          h("div", {className: "rc-kpi"},
            h("div", {className: "rc-kpiBox"},
              h("div", {className: "label"}, "Ultimo Test Run"),
              h("div", {className: "value"}, latestTest ? `${latestTest.Status} (fail: ${latestTest.MethodsFailed || 0})` : "—"),
              h("div", {className: "rc-muted"}, latestTest ? `Start: ${formatDt(latestTest.StartTime)} • End: ${formatDt(latestTest.EndTime)}` : "Permessi/nessun dato")
            ),
            h("div", {className: "rc-kpiBox"},
              h("div", {className: "label"}, "Ultimo Deploy"),
              h("div", {className: "value"}, latestDeploy ? `${latestDeploy.Status} (err: ${latestDeploy.NumberComponentErrors || 0})` : "—"),
              h("div", {className: "rc-muted"}, latestDeploy ? `Creato: ${formatDt(latestDeploy.CreatedDate)} • Finito: ${formatDt(latestDeploy.CompletedDate)}` : "Permessi/nessun dato")
            ),
            h("div", {className: "rc-kpiBox"},
              h("div", {className: "label"}, "Code Coverage (org-wide)"),
              h("div", {className: "value"}, m.preflight.coverage == null ? "—" : `${m.preflight.coverage}%`),
              h("div", {className: "rc-muted"}, m.preflight.coverage == null ? "Non disponibile o permessi insufficienti" : "Valore aggregato (Tooling)")
            )
          ),

          decision.reasons.length > 0 && h("div", {className: "slds-m-top_small"},
            h("div", {className: "slds-text-title_caps rc-danger"}, "Motivi NO‑GO"),
            h("ul", {className: "slds-list_dotted slds-m-top_x-small"},
              decision.reasons.map((r, i) => h("li", {key: i}, r))
            )
          ),
          decision.warnings.length > 0 && h("div", {className: "slds-m-top_small"},
            h("div", {className: "slds-text-title_caps rc-warn"}, "Warning"),
            h("ul", {className: "slds-list_dotted slds-m-top_x-small"},
              decision.warnings.map((r, i) => h("li", {key: i}, r))
            )
          ),

          m.selfTest.results.length > 0 && h("div", {className: "slds-m-top_small"},
            h("div", {className: "slds-text-title_caps"}, "Risultati Self-test"),
            h("div", {className: "rc-tableWrap slds-m-top_x-small"},
              h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered"},
                h("thead", {},
                  h("tr", {},
                    h("th", {}, "Test"),
                    h("th", {}, "Esito"),
                    h("th", {}, "Durata"),
                    h("th", {}, "Errore")
                  )
                ),
                h("tbody", {},
                  m.selfTest.results.map((r, idx) => h("tr", {key: idx},
                    h("td", {}, r.name),
                    h("td", {}, r.ok ? h("span", {className: "rc-success"}, "OK") : h("span", {className: "rc-danger"}, "FAIL")),
                    h("td", {}, `${r.ms} ms`),
                    h("td", {className: "rc-mono"}, r.ok ? "—" : (r.message || "—"))
                  ))
                )
              )
            )
          ),

          m.errorMessages.length > 0 && h(AlertBanner, {
            type: "error",
            bannerText: "Ci sono errori nel caricamento dati. Apri la tab 'Log' ed esporta i log per debug.",
            iconName: "error",
            iconTitle: "Errore"
          })
        )
      ),

      // Tabs
      h(Tabs, {model: m, state: this.state, setState: (s) => this.setState(s)})
    );
  }
}

function Tabs({model, state, setState}) {
  const [tab, setTab] = React.useState("preflight");

  return h("div", {},
    h("div", {className: "slds-tabs_default"},
      h("ul", {className: "slds-tabs_default__nav", role: "tablist"},
        TabBtn({id: "preflight", label: "Pre‑Flight", tab, setTab}),
        TabBtn({id: "deploy", label: "Deploy Watch", tab, setTab}),
        TabBtn({id: "packet", label: "Release Packet", tab, setTab}),
        TabBtn({id: "drift", label: "Drift", tab, setTab}),
        TabBtn({id: "agent", label: "Agent locale", tab, setTab}),
        TabBtn({id: "log", label: "Log", tab, setTab}),
        TabBtn({id: "guida", label: "Guida", tab, setTab})
      ),
      h("div", {className: "slds-tabs_default__content slds-show slds-p-top_small"},
        tab === "preflight" && h(PreflightTab, {model}),
        tab === "deploy" && h(DeployTab, {model}),
        tab === "packet" && h(PacketTab, {model, state, setState}),
        tab === "drift" && h(DriftTab, {model, state, setState}),
        tab === "agent" && h(AgentTab, {model}),
        tab === "log" && h(LogTab, {model}),
        tab === "guida" && h(GuideTab, {model})
      )
    )
  );

  function TabBtn({id, label, tab, setTab}) {
    const isActive = tab === id;
    return h("li", {className: "slds-tabs_default__item" + (isActive ? " slds-is-active" : ""), role: "presentation"},
      h("a", {
        className: "slds-tabs_default__link",
        href: "#",
        role: "tab",
        "aria-selected": isActive ? "true" : "false",
        onClick: (e) => { e.preventDefault(); setTab(id); }
      }, label)
    );
  }
}

function PreflightTab({model}) {
  const limits = model.preflight.limits;
  const keyLimits = [
    {k: "DailyApiRequests", label: "Daily API Requests"},
    {k: "ConcurrentAsyncGetReportInstances", label: "Concurrent Async Reports"},
    {k: "DataStorageMB", label: "Data Storage (MB)"},
    {k: "FileStorageMB", label: "File Storage (MB)"},
    {k: "HourlyAsyncReportRuns", label: "Hourly Async Reports"},
  ];

  return h("div", {},
    h("div", {className: "rc-inlineHelp slds-m-bottom_small"},
      h("div", {style: {fontWeight: 800}}, "Come usarlo (esempio rapido)"),
      h("div", {}, "1) Premi “Aggiorna dati”. 2) Se vedi NO‑GO, apri i motivi. 3) Correggi e ricarica. 4) Quando è GO, esporta il Release Packet.")
    ),
    h("div", {className: "slds-grid slds-wrap slds-gutters"},
      h("div", {className: "slds-col slds-size_1-of-1 slds-large-size_1-of-2"},
        h("article", {className: "slds-card rc-card"},
          h("div", {className: "slds-card__header slds-grid slds-grid_align-spread slds-p-around_small"},
            h("div", {},
              h("div", {className: "slds-text-title_caps"}, "Limiti (selezione)"),
              h("div", {className: "rc-muted"}, "Mostro solo quelli che tipicamente causano incidenti.")
            ),
            h("button", {className: "slds-button slds-button_neutral", onClick: () => {
              if (!limits) return;
              downloadText(`limits-${model.sfHost}.json`, JSON.stringify(limits, null, 2));
              model.toast("success", "Export", "limits.json salvato");
            }}, "Esporta limits.json")
          ),
          h("div", {className: "slds-card__body slds-p-around_small"},
            !limits ? h("div", {className: "rc-muted"}, "Nessun dato (premi Aggiorna dati).") :
              h("div", {className: "rc-tableWrap"},
                h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered"},
                  h("thead", {}, h("tr", {},
                    h("th", {}, "Limite"),
                    h("th", {}, "Remaining"),
                    h("th", {}, "Max"),
                    h("th", {}, "Usato")
                  )),
                  h("tbody", {},
                    keyLimits.map(({k, label}) => {
                      const obj = limits[k];
                      const max = obj?.Max;
                      const rem = obj?.Remaining;
                      const used = (max != null && rem != null && max > 0) ? (1 - (rem / max)) : null;
                      return h("tr", {key: k},
                        h("td", {}, label),
                        h("td", {className: "rc-mono"}, rem ?? "—"),
                        h("td", {className: "rc-mono"}, max ?? "—"),
                        h("td", {}, used == null ? "—" : formatPct(used))
                      );
                    })
                  )
                )
              )
          )
        )
      ),
      h("div", {className: "slds-col slds-size_1-of-1 slds-large-size_1-of-2"},
        h("article", {className: "slds-card rc-card"},
          h("div", {className: "slds-card__header slds-p-around_small"},
            h("div", {className: "slds-text-title_caps"}, "Note importanti"),
            h("div", {className: "rc-muted"}, "Se alcune query falliscono, è quasi sempre un tema di permessi (Tooling API) o API access control.")
          ),
          h("div", {className: "slds-card__body slds-p-around_small"},
            h("ul", {className: "slds-list_dotted"},
              h("li", {}, h("b", {}, "403 / Forbidden"), ": profilo senza accesso a Tooling API o endpoint bloccato."),
              h("li", {}, h("b", {}, "401 / Unauthorized"), ": sessione scaduta. Ricarica la pagina Salesforce e riprova."),
              h("li", {}, h("b", {}, "Network error"), ": offline / VPN / restrizioni di rete."),
              h("li", {}, "Se hai dubbi: vai in tab ", h("b", {}, "Log"), " e fai ", h("b", {}, "Esporta log"), ".")
            )
          )
        )
      )
    )
  );
}

function DeployTab({model}) {
  const rows = model.preflight.latestDeploys || [];
  return h("div", {},
    h("div", {className: "slds-m-bottom_small rc-inlineHelp"},
      h("div", {style: {fontWeight: 800}}, "A cosa serve"),
      h("div", {}, "Ti mostra gli ultimi deploy (Tooling DeployRequest). Se un deploy fallisce, qui trovi subito Status + errori.")
    ),
    h("div", {className: "rc-tableWrap"},
      h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered"},
        h("thead", {}, h("tr", {},
          h("th", {}, "Created"),
          h("th", {}, "Status"),
          h("th", {}, "Errors"),
          h("th", {}, "Deployed"),
          h("th", {}, "Dettaglio")
        )),
        h("tbody", {},
          rows.length === 0
            ? h("tr", {}, h("td", {colSpan: 5, className: "rc-muted"}, "Nessun dato (premi Aggiorna dati)."))
            : rows.map((r) => {
              const isBad = ["Failed", "Error"].includes(String(r.Status)) || Number(r.NumberComponentErrors || 0) > 0;
              return h("tr", {key: r.Id},
                h("td", {}, formatDt(r.CreatedDate)),
                h("td", {}, isBad ? h("span", {className: "rc-danger"}, r.Status) : r.Status),
                h("td", {className: "rc-mono"}, r.NumberComponentErrors ?? "—"),
                h("td", {className: "rc-mono"}, r.NumberComponentsDeployed ?? "—"),
                h("td", {},
                  r.ErrorMessage
                    ? h("button", {className: "slds-button slds-button_neutral", onClick: () => {
                      copyToClipboard(String(r.ErrorMessage));
                      model.toast("success", "Copiato", "ErrorMessage copiato in clipboard");
                    }}, "Copia errore")
                    : h("span", {className: "rc-muted"}, "—")
                )
              );
            })
        )
      )
    )
  );
}

function PacketTab({model, state, setState}) {
  const addItem = state.addItem || {type: "Flow", name: "", note: ""};
  const xml = buildPackageXml(model.cart.map(({type, name}) => ({type, name})));

  return h("div", {},
    h("div", {className: "slds-grid slds-wrap slds-gutters"},
      h("div", {className: "slds-col slds-size_1-of-1 slds-large-size_5-of-12"},
        h("article", {className: "slds-card rc-card"},
          h("div", {className: "slds-card__header slds-p-around_small slds-grid slds-grid_align-spread"},
            h("div", {},
              h("div", {className: "slds-text-title_caps"}, "Carrello Release"),
              h("div", {className: "rc-muted"}, "Aggiungi i componenti da rilasciare e genera il package.xml.")
            ),
            h("div", {style: {display: "flex", gap: "8px", flexWrap: "wrap"}},
              h("button", {className: "slds-button slds-button_neutral", onClick: () => model.clearCart()}, "Svuota"),
              h("button", {className: "slds-button slds-button_neutral", onClick: () => model.exportPackageXml()}, "Scarica package.xml"),
              h("button", {className: "slds-button slds-button_neutral", onClick: () => model.copyPackageXml()}, "Copia package.xml")
            )
          ),
          h("div", {className: "slds-card__body slds-p-around_small"},
            h("div", {className: "slds-form slds-m-bottom_small"},
              h("div", {className: "slds-form-element slds-m-bottom_x-small"},
                h("label", {className: "slds-form-element__label"}, "Tipo metadata"),
                h("div", {className: "slds-form-element__control"},
                  h("select", {
                    className: "slds-select",
                    value: addItem.type,
                    onChange: (e) => setState({addItem: {...addItem, type: e.target.value}})
                  }, METADATA_TYPES.map(t => h("option", {key: t.value, value: t.value}, `${t.label} (es. ${t.example})`)))
                )
              ),
              h("div", {className: "slds-form-element slds-m-bottom_x-small"},
                h("label", {className: "slds-form-element__label"}, "Nome (API / fullName)"),
                h("div", {className: "slds-form-element__control"},
                  h("input", {
                    className: "slds-input rc-mono",
                    placeholder: "Es. UpdateQuotePaymentTerm / Account.MyField__c / Account-Account Layout",
                    value: addItem.name,
                    onChange: (e) => setState({addItem: {...addItem, name: e.target.value}})
                  })
                )
              ),
              h("div", {className: "slds-form-element"},
                h("label", {className: "slds-form-element__label"}, "Nota (opzionale)"),
                h("div", {className: "slds-form-element__control"},
                  h("input", {
                    className: "slds-input",
                    placeholder: "Perché è stato cambiato? (es. ticket CRM-1287)",
                    value: addItem.note,
                    onChange: (e) => setState({addItem: {...addItem, note: e.target.value}})
                  })
                )
              ),
              h("div", {className: "slds-m-top_small", style: {display: "flex", gap: "8px", flexWrap: "wrap"}},
                h("button", {className: "slds-button slds-button_brand", onClick: () => {
                  if (!addItem.name.trim()) {
                    model.toast("warning", "Manca il nome", "Inserisci il nome API/fullName.");
                    return;
                  }
                  model.addToCart(addItem);
                  setState({addItem: {...addItem, name: "", note: ""}});
                }}, "Aggiungi"),
                h("button", {className: "slds-button slds-button_neutral", onClick: () => model.getActiveTabUrl()}, "Usa URL tab attiva (solo per nota)"),
                h("button", {className: "slds-button slds-button_neutral", onClick: () => model.exportPacket()}, "Esporta Packet")
              )
            ),

            model.cart.length === 0 ? h("div", {className: "rc-muted"}, "Carrello vuoto.") :
              h("div", {className: "rc-tableWrap"},
                h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered"},
                  h("thead", {}, h("tr", {},
                    h("th", {}, "Tipo"),
                    h("th", {}, "Nome"),
                    h("th", {}, "Nota"),
                    h("th", {}, "")
                  )),
                  h("tbody", {},
                    model.cart.map(it => h("tr", {key: it.id},
                      h("td", {}, it.type),
                      h("td", {className: "rc-mono"}, it.name),
                      h("td", {}, it.note || h("span", {className: "rc-muted"}, "—")),
                      h("td", {},
                        h("button", {className: "slds-button slds-button_destructive slds-button_x-small", onClick: () => model.removeFromCart(it.id)}, "Rimuovi")
                      )
                    ))
                  )
                )
              )
          )
        )
      ),

      h("div", {className: "slds-col slds-size_1-of-1 slds-large-size_7-of-12"},
        h("article", {className: "slds-card rc-card"},
          h("div", {className: "slds-card__header slds-p-around_small slds-grid slds-grid_align-spread"},
            h("div", {},
              h("div", {className: "slds-text-title_caps"}, "Output"),
              h("div", {className: "rc-muted"}, "Questo è il package.xml generato dal carrello.")
            ),
            h("button", {className: "slds-button slds-button_neutral", onClick: () => {
              copyToClipboard(xml);
              model.toast("success", "Copiato", "package.xml copiato in clipboard");
            }}, "Copia")
          ),
          h("div", {className: "slds-card__body slds-p-around_small"},
            h("pre", {className: "rc-logBox rc-mono", style: {maxHeight: "420px"}}, xml)
          )
        )
      )
    )
  );
}

function DriftTab({model, state, setState}) {
  return h("div", {},
    h("div", {className: "rc-inlineHelp slds-m-bottom_small"},
      h("div", {style: {fontWeight: 800}}, "Drift (base)"),
      h("div", {}, "1) Apri UAT, salva snapshot. 2) Apri PROD, vai qui e confronta. ",
        "Oggi confrontiamo solo i Flow attivi: è il 20% che evita l’80% dei bug fantasma."
      )
    ),
    h("div", {style: {display: "flex", gap: "8px", flexWrap: "wrap"}},
      h("button", {className: "slds-button slds-button_brand", onClick: () => model.createSnapshot()}, "Salva snapshot di questa org"),
      h("button", {className: "slds-button slds-button_neutral", onClick: async () => {
        const res = await model.compareWithSnapshot();
        setState({drift: res});
        if (res.ok) model.toast("success", "Drift", "Confronto completato");
        else model.toast("error", "Drift", res.message);
      }}, "Confronta con snapshot"),
      h("button", {className: "slds-button slds-button_neutral", onClick: () => {
        if (!model.snapshot) { model.toast("warning", "Nessuno snapshot", "Salva uno snapshot prima."); return; }
        downloadText(`snapshot-${model.snapshot.sfHost}-${model.snapshot.createdAt.replaceAll(":", "-")}.json`, JSON.stringify(model.snapshot, null, 2));
        model.toast("success", "Export", "snapshot esportato");
      }}, "Esporta snapshot"),
      h("button", {className: "slds-button slds-button_destructive", onClick: () => model.clearSnapshot()}, "Elimina snapshot")
    ),

    h("div", {className: "slds-m-top_small"},
      model.snapshot
        ? h("div", {className: "rc-muted"}, `Snapshot salvato: ${model.snapshot.sfHost} • ${formatDt(model.snapshot.createdAt)}`)
        : h("div", {className: "rc-muted"}, "Nessuno snapshot salvato.")
    ),

    state.drift && h("div", {className: "slds-m-top_small"},
      !state.drift.ok ? h("div", {className: "rc-danger"}, state.drift.message) :
        (state.drift.diffs.length === 0
          ? h("div", {className: "rc-success"}, "Nessuna differenza sui Flow attivi 🎉")
          : h("div", {className: "rc-tableWrap"},
            h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered"},
              h("thead", {}, h("tr", {},
                h("th", {}, "Tipo"),
                h("th", {}, "Nome"),
                h("th", {}, "Stato"),
                h("th", {}, "Snapshot"),
                h("th", {}, "Org corrente")
              )),
              h("tbody", {},
                state.drift.diffs.map((d, i) => h("tr", {key: i},
                  h("td", {}, d.type),
                  h("td", {className: "rc-mono"}, d.name),
                  h("td", {}, d.status),
                  h("td", {className: "rc-mono"}, d.a ? `v${d.a.version}` : "—"),
                  h("td", {className: "rc-mono"}, d.b ? `v${d.b.version}` : "—")
                ))
              )
            )
          )
        )
    )
  );
}

function AgentTab({model}) {
  return h("div", {},
    h("div", {className: "rc-inlineHelp slds-m-bottom_small"},
      h("div", {style: {fontWeight: 800}}, "Agent locale (predisposizione)"),
      h("div", {}, "Questa tab prepara l'integrazione col tuo script Python sul PC: retrieve via sf CLI + commit Git.",
        " Quando l’agent non è avviato, vedrai un errore chiaro e un log esportabile.")
    ),
    h("div", {className: "slds-form"},
      h("div", {className: "slds-form-element slds-m-bottom_x-small"},
        h("label", {className: "slds-checkbox_toggle slds-grid"},
          h("span", {className: "slds-form-element__label slds-m-bottom_none"}, "Abilita agent locale"),
          h("input", {
            type: "checkbox",
            checked: model.agent.enabled,
            onChange: (e) => model.saveAgentSettings(e.target.checked, model.agent.url)
          }),
          h("span", {className: "slds-checkbox_faux_container", "aria-live": "assertive"},
            h("span", {className: "slds-checkbox_faux"}),
            h("span", {className: "slds-checkbox_on"}, "ON"),
            h("span", {className: "slds-checkbox_off"}, "OFF")
          )
        )
      ),
      h("div", {className: "slds-form-element slds-m-bottom_small"},
        h("label", {className: "slds-form-element__label"}, "URL agent (default: http://127.0.0.1:8765)"),
        h("div", {className: "slds-form-element__control"},
          h("input", {
            className: "slds-input rc-mono",
            value: model.agent.url,
            onChange: (e) => model.saveAgentSettings(model.agent.enabled, e.target.value)
          })
        ),
        h("div", {className: "rc-muted slds-m-top_x-small"},
          "Nota: l’agent deve rispondere con CORS abilitato (Access-Control-Allow-Origin)."
        )
      ),
      h("button", {className: "slds-button slds-button_brand", onClick: () => model.sendRetrieveAndCommitToAgent()},
        "Invia: Retrieve + Git commit (via agent)"
      )
    )
  );
}

function LogTab({model}) {
  const logs = Logger.load(model.sfHost);

  return h("div", {},
    h("div", {style: {display: "flex", gap: "8px", flexWrap: "wrap"}},
      h("button", {className: "slds-button slds-button_neutral", onClick: () => model.exportLogs()}, "Esporta log (JSON)"),
      h("button", {className: "slds-button slds-button_neutral", onClick: () => { copyToClipboard(JSON.stringify(logs, null, 2)); model.toast("success", "Copiato", "Log copiato in clipboard"); }}, "Copia log"),
      h("button", {className: "slds-button slds-button_destructive", onClick: () => { Logger.clear(model.sfHost); model.toast("info", "Log", "Log cancellato"); model.didUpdate(); }}, "Cancella log")
    ),
    h("div", {className: "slds-m-top_small rc-logBox"},
      logs.length === 0
        ? h("div", {className: "rc-logLine"}, "Nessun log ancora.")
        : logs.slice(-250).map((l, idx) => h("div", {key: idx, className: "rc-logLine"},
          `[${l.ts}] ${String(l.level).toUpperCase()} — ${l.message} ${l.meta ? safeJson(l.meta) : ""}`
        ))
    ),
    logs.length > 250 && h("div", {className: "rc-muted slds-m-top_x-small"}, "Mostro gli ultimi 250 log (esporta per avere tutto).")
  );
}

function GuideTab({model}) {
  return h("div", {},
    h("article", {className: "slds-card rc-card"},
      h("div", {className: "slds-card__header slds-p-around_small"},
        h("div", {className: "slds-text-title_caps"}, "Guida rapida (con esempi)"),
        h("div", {className: "rc-muted"}, "Spiegazioni semplici, passo-passo.")
      ),
      h("div", {className: "slds-card__body slds-p-around_small"},
        h("h2", {className: "slds-text-heading_small slds-m-bottom_x-small"}, "1) Pre‑Flight GO/NO‑GO"),
        h("ul", {className: "slds-list_dotted slds-m-bottom_small"},
          h("li", {}, "Premi ", h("b", {}, "Aggiorna dati"), "."),
          h("li", {}, "Se vedi ", h("b", {}, "NO‑GO"), ", apri i motivi: di solito sono ", h("b", {}, "test falliti"), " o ", h("b", {}, "deploy con errori"), "."),
          h("li", {}, "Correggi e ripeti. Quando è GO, esporta il packet.")
        ),

        h("h2", {className: "slds-text-heading_small slds-m-bottom_x-small"}, "2) Release Packet (carrello + package.xml)"),
        h("div", {className: "slds-m-bottom_x-small"}, "Esempio: hai modificato un Flow e un Permission Set."),
        h("pre", {className: "rc-logBox rc-mono", style: {maxHeight: "160px"}}, `Flow: UpdateQuotePaymentTerm\nPermissionSet: Sales_User`),
        h("div", {className: "slds-m-bottom_small"}, "Li aggiungi al carrello, poi scarichi il ", h("b", {}, "package.xml"), " o lo copi in clipboard."),

        h("h2", {className: "slds-text-heading_small slds-m-bottom_x-small"}, "3) Deploy Watch"),
        h("ul", {className: "slds-list_dotted slds-m-bottom_small"},
          h("li", {}, "Se un deploy fallisce, premi ", h("b", {}, "Copia errore"), " e incollalo nel ticket."),
          h("li", {}, "Ti evita di cercare l’errore in 3 schermate diverse.")
        ),

        h("h2", {className: "slds-text-heading_small slds-m-bottom_x-small"}, "4) Drift (bug fantasma)"),
        h("ul", {className: "slds-list_dotted slds-m-bottom_small"},
          h("li", {}, "Apri UAT → salva snapshot."),
          h("li", {}, "Apri PROD → confronta snapshot."),
          h("li", {}, "Se un Flow attivo ha versione diversa, lo vedi subito.")
        ),

        h("h2", {className: "slds-text-heading_small slds-m-bottom_x-small"}, "5) Log esportabili (per debug serio)"),
        h("ul", {className: "slds-list_dotted"},
          h("li", {}, "Quando qualcosa non funziona: vai in tab ", h("b", {}, "Log"), " → ", h("b", {}, "Esporta log"), "."),
          h("li", {}, "Nei log trovi: endpoint chiamati, errori 401/403, messaggi Tooling, ecc.")
        )
      )
    ),

    h("div", {className: "rc-muted slds-m-top_small"},
      "Nota: questo Cockpit è pensato per l’80/20. Puoi estenderlo con Dependency Resolver e Change Recorder avanzato."
    )
  );
}

function init() {
  const host = new URLSearchParams(window.location.search).get("host");
  if (!host) {
    ReactDOM.render(h("div", {className: "rc-wrap"}, h("div", {className: "slds-text-color_error"}, "Parametro host mancante.")), document.getElementById("root"));
    return;
  }

  sfConn.getSession(host).then(() => {
    const model = new Model(host);
    ReactDOM.render(h(App, {model}), document.getElementById("root"));
  }).catch(err => {
    const msg = err && err.message ? err.message : String(err);
    Logger.add(host, "error", "getSession failed", {message: msg});
    ReactDOM.render(h("div", {className: "rc-wrap"},
      h("div", {className: "slds-text-color_error"}, "Impossibile ottenere la sessione. Apri Salesforce in un tab, fai login e riprova."),
      h("div", {className: "rc-mono slds-m-top_small"}, msg)
    ), document.getElementById("root"));
  });
}

init();
