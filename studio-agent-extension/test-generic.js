// Node smoke test for providers/generic.js site selection + length cap (node test-generic.js). Not shipped.
const fs = require("fs");
const load = (host, search = "") => {
  globalThis.location = { hostname: host, pathname: "/", search };
  globalThis.document = { addEventListener() {} };
  return new Function(fs.readFileSync(__dirname + "/core/config.js", "utf8") + ";" +
    fs.readFileSync(__dirname + "/providers/generic.js", "utf8") + "; return ZSProvider;")();
};
let fail = 0;
const ok = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); if (!c) fail = 1; };
ok("grok picked", load("grok.com").id === "grok");
ok("alice picked", load("alice.yandex.ru").displayName === "Алиса");
ok("plain google search stays off", load("www.google.com", "?q=x") === null);
ok("google AI mode on", load("www.google.com", "?q=x&udm=50").id === "google");
ok("unknown host off", load("example.com") === null);
const P = load("www.perplexity.ai");
const big = "Output of 'x':\n" + "a".repeat(40000) + "TAIL";
const cut = P.fitToCap(big);
ok("result capped to 7500", cut.length <= 7500 && cut.startsWith("Output of 'x'") && cut.endsWith("TAIL"));
ok("system prompt never cut", P.fitToCap("⟦ZS-SYS⟧" + "b".repeat(20000)).length === "⟦ZS-SYS⟧".length + 20000);
ok("short text untouched", P.fitToCap("hi") === "hi");
process.exitCode = fail;
