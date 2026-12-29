import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { Elm327Client, NativeElmTransport, NativeBleElmTransport, FakeElmTransport,
  calculateSessionStats, sessionToCsv, buildAiAnalysisPrompt } from "../src/core.js";
import { ECT_FIELDS, ECT_GROUPS, ECT_MODE, ECT_CALIBRATION, decodeEctGroup, collectEngineEct, ectChartPoints } from "../src/engine-ect.js";
import { initEctPanel, renderEctSample, updateEctPanel } from "../src/engine-ect-ui.js";
import { isProfileReadOnlyCommand } from "../src/vehicle-profiles.js";

// Synthetic header-on ASCII ELM327 replies. No vehicle identifiers or logs.
function iso(bytes) {
  function frame(parts) { return "7E8" + Buffer.from(parts).toString("hex").toUpperCase().padEnd(16, "0"); }
  if (bytes.length <= 7) return frame([bytes.length, ...bytes]) + "\r>";
  const lines = [frame([0x10, bytes.length, ...bytes.slice(0, 6)])];
  for (let i = 6, seq = 0x21; i < bytes.length; i += 7) lines.push(frame([seq++, ...bytes.slice(i, i + 7)]));
  return lines.join("\r") + "\r>";
}
const cal = (id = "35360000") => iso([0x49, 4, 1, ...Buffer.from(id.padEnd(16, "\0"))]);
const dd = [0x61, 0xdd, 11, 37, 0, 0xff, 75, 0x23, 0x57, 8, 7, 6];
const df = [0x61, 0xdf, 0x11, 0x22, 0x17, 0x70, ...Array(16).fill(0), 0x18, 0x22];
const signals = {
  "210C": iso([0x61, 0x0c, 0x1f, 0x43]), "21DD": iso(dd), "2123": iso([0x61, 0x23, 0x13, 0x88]),
  "21DF": iso(df), "210B": iso([0x61, 11, 100]), "2110": iso([0x61, 16, 0x0d, 0x80])
};
const expected = { rpm: 2000, accelPosition: 14.45, railPressure: 50000, railPressureTarget: 60000,
  targetPumpScvCurrent: 1130.8, map: 125, boostPressureTarget: 120.66, actualThrottlePosition: -1, maf: 34.56 };
const sendReply = cmd => cmd.startsWith("AT") ? cmd + "\rOK\r>" : cmd === "0904" ? cal() : signals[cmd] ?? "NO DATA\r>";
const cleanup = ["ATCRA", "ATH0", "ATSH7E0"];
function harness(reply = sendReply, Transport = NativeElmTransport) {
  const commands = [], traffic = [], samples = [];
  const bridge = {
    connect() {}, pairedDevices() {}, scanDevices() {},
    send(cmd) { commands.push(cmd); return reply(cmd, samples.length); }
  };
  const client = new Elm327Client(new Transport(bridge), row => traffic.push(row), undefined,
    { vehicleKey: "is220d", wait: async () => {} });
  client.connected = client.ecuConnected = true;
  const run = (count = 1, extra = {}) => client.recordEngineEct({
    stopped: () => samples.length >= count,
    onSample: row => samples.push(row), ...extra
  });
  return { client, commands, samples, traffic, run };
}

test("all nine quantities use Techstream precision and distinct target / actual values", () => {
  const row = {};
  for (const [command, raw] of Object.entries(signals)) {
    const { values, invalid } = decodeEctGroup(command, raw);
    assert.deepEqual(invalid, []);
    Object.assign(row, values);
  }
  assert.deepEqual(row, expected);
  assert.deepEqual(ECT_FIELDS.map(f => f.id), Object.keys(expected));
  assert.deepEqual(ECT_FIELDS.map(f => f.unit), ["rpm", "%", "kPa", "kPa", "mA", "kPa", "kPa", "%", "g/s"]);
  assert.deepEqual(ECT_GROUPS, ["210C", "21DD", "2123", "21DF", "210B", "2110"]);
  for (const cmd of ECT_GROUPS) assert.equal(isProfileReadOnlyCommand(cmd, "is220d"), false);
});

test("compact DD skips precisely the unsupported byte, including with spaces and DLC", () => {
  const compact = dd.filter((_, i) => i !== 4);
  const raw = iso(compact).replaceAll("7E8", "7E8 8 ").toLowerCase();
  assert.deepEqual(decodeEctGroup("21DD", "21 DD\rSEARCHING...\r" + raw), decodeEctGroup("21DD", iso(dd)));
  const invalid = dd.slice();
  invalid[5] = 125;
  const result = decodeEctGroup("21DD", iso(invalid));
  assert.deepEqual(result.invalid, ["Actual Throttle Position"]);
  assert.equal(result.values.actualThrottlePosition, undefined);
  assert.equal(result.values.accelPosition, 14.45);
});

test("only complete, correctly addressed, sequenced frames with exact service, ID and size are accepted", () => {
  for (const raw of [
    iso(df).replace("7E8", "7EA"), iso(df).replace("7E822", "7E823"),
    iso(df).split("\r").slice(0, 3).join("\r"), iso(df.slice(0, -1)),
    iso(df).replace("61DF", "41DF"), iso(df).replace("61DF", "61DD"),
    iso(df).replace("7E8", "7E87"), "61DF" + "00".repeat(22), "NO DATA", ""
  ]) assert.throws(() => decodeEctGroup("21DF", raw));
  assert.throws(() => decodeEctGroup("21DF", "7E8037F2131"), /NRC 31/);
  assert.throws(() => decodeEctGroup("219C", "7E803619C00"), /Tuntematon/);
  assert.throws(() => decodeEctGroup("21DD", iso(dd.slice(0, -2))));
  assert.throws(() => decodeEctGroup("210C", "7E804610C00"));
});

test("one exclusive Classic or BLE operation per session, deterministic setup and six reads per cycle", async () => {
  for (const Transport of [NativeElmTransport, NativeBleElmTransport]) {
    const h = harness(sendReply, Transport);
    const job = h.run(2);
    await assert.rejects(h.client.command("0100"), /Lopeta/);
    await assert.rejects(h.run());
    await job;
    assert.deepEqual(h.commands, ["ATE0","ATL0","ATSP6","ATCAF1","ATCFC1","ATAL","ATH1","ATS0",
      "ATAT1","ATST32","ATSH7E0","ATCRA7E8","0904", ...ECT_GROUPS, ...ECT_GROUPS, ...cleanup]);
    assert.deepEqual(new Set(h.traffic.map(t => t.transactionId)), new Set(["ECT-1"]));
    assert.equal(h.samples.length, 2);
    for (const row of h.samples) {
      assert.deepEqual(row.values, expected);
      assert.deepEqual(row.raw, signals);
      assert.equal(row.received, 9);
      assert.equal(row.error, "");
    }
    await h.client.command("ATI");
    assert.equal(h.commands.at(-1), "ATI");
  }
});

test("no transmission for unconnected ECU, wrong vehicle, binary Quicklynks and demo transport", async () => {
  for (const override of [{ecuConnected:false}, {connected:false}, {vehicleKey:"ct200h"}, {vehicleKey:"auto"},
    {binaryQuicklynks:true}, {transport:new FakeElmTransport()}]) {
    const h = harness();
    Object.assign(h.client, override);
    await assert.rejects(h.run(), /IS220d/);
    assert.deepEqual(h.commands, []);
  }
});

test("wrong calibration, partial identification or failed setup prevent live requests and restore ELM", async () => {
  for (const [cmd, value] of [["0904",cal("35360001")], ["0904",cal().split("\r")[0]], ["ATH1","?"], ["ATCRA7E8","NO DATA"]]) {
    const h = harness(c => c === cmd ? value : sendReply(c));
    await assert.rejects(h.run());
    assert.equal(h.commands.some(c => ECT_GROUPS.includes(c)), false);
    assert.deepEqual(h.commands.slice(-3), cleanup);
    assert.equal(h.client.engineEctActive, false);
    assert.deepEqual(h.samples, []);
  }
});

test("missing DD never carries forward pedal, throttle or current and never substitutes another PID", async () => {
  const h = harness((cmd, i) => cmd === "21DD" && i === 1 ? "NO DATA\r>" : sendReply(cmd));
  await h.run(3);
  assert.deepEqual(h.samples.map(s => s.received), [9, 6, 9]);
  const middle = h.samples[1];
  assert.match(middle.error, /21DD/);
  assert.equal(middle.raw["21DD"], "NO DATA\r>");
  assert.equal(middle.values.accelPosition, undefined);
  assert.equal(middle.values.actualThrottlePosition, undefined);
  assert.equal(middle.values.targetPumpScvCurrent, undefined);
  assert.equal(middle.values.railPressureTarget, expected.railPressureTarget);
  assert.equal(h.commands.includes("01DD"), false);
});

test("only documented 01 fallbacks are used and MAP scaling follows the actual reply", async () => {
  const alt = { "010C": iso([0x41, 12, 0x1f, 0x40]), "010B": iso([0x41, 11, 100]),
    "0123": iso([0x41, 35, 0x13, 0x88]), "0110": iso([0x41, 16, 0x0d, 0x80]) };
  let clock = 0;
  const rows = [];
  await collectEngineEct({
    send: async cmd => {
      clock += 8;
      if (cmd === "2123") return "7E8037F2131";
      if (cmd.startsWith("21") && alt["01"+cmd.slice(2)]) return "NO DATA";
      return alt[cmd] || sendReply(cmd);
    },
    stopped: () => rows.length === 2, pause: async () => {}, now: () => clock, onSample: s => rows.push(s)
  });
  for (const row of rows) assert.deepEqual(row.values, { ...expected, map:100 });
  assert.equal(rows[0].durationMs, 80);
  assert.equal(rows[0].offsets["210C"], 8);
  assert.equal(rows[0].offsets["010C"], 16);
  assert.equal(rows[1].durationMs, 48);
  assert.deepEqual(Object.keys(rows[1].raw).sort(), ["010C","21DD","0123","21DF","010B","0110"].sort());
});

test("malformed or misaddressed readings never trigger a standards fallback", async () => {
  const h = harness(cmd => cmd === "210B" ? signals[cmd].replace("7E8","7EA") : sendReply(cmd));
  await h.run();
  assert.equal(h.samples[0].values.map, undefined);
  assert.equal(h.commands.includes("010B"), false);
  assert.match(h.samples[0].error, /7E8/);
});

test("orderly stop completes the current cycle, explicit disconnect aborts immediately", async () => {
  for (const abort of [false, true]) {
    let stop = false;
    const h = harness(cmd => {
      if (cmd === "21DD") stop = true;
      return sendReply(cmd);
    });
    await h.run(1, { stopped: () => stop, aborted: () => stop && abort });
    assert.equal(h.samples.length, 1);
    assert.equal(h.samples[0].received, abort ? 4 : 9);
    assert.equal(h.commands.includes("21DF"), !abort);
    assert.deepEqual(h.commands.slice(-3), cleanup);
  }
});

test("partial data survives a transport timeout, three empty cycles stop the session", async () => {
  const h = harness(cmd => cmd === "21DF" ? "__TIMEOUT__7E8101861DF" : sendReply(cmd));
  await assert.rejects(h.run(), /Aikakatkaisu/);
  assert.equal(h.samples[0].received, 5);
  assert.equal(h.samples[0].raw["21DF"], "7E8101861DF");
  assert.equal(h.samples[0].connected, false);
  assert.deepEqual(h.commands.slice(-3), cleanup);
  const none = harness(cmd => /^(21|01)/.test(cmd) ? "NO DATA" : sendReply(cmd));
  await assert.rejects(none.run(4), /Kolme kierrosta/);
  assert.equal(none.samples.length, 3);
  assert.deepEqual(none.commands.slice(-3), cleanup);
});

test("persistence failures still release the adapter and preserve the original error", async () => {
  const h = harness(cmd => cmd === "ATCRA" ? "?" : sendReply(cmd));
  await assert.rejects(h.run(1, {onSample() { throw Error("quota"); }}), /quota/);
  assert.equal(h.client.engineEctActive, false);
  assert.deepEqual(h.commands.slice(-3), cleanup);
});

test("CSV has nine ordered columns, raw provenance, chronological markers, correct stats and empty cells", async () => {
  const h = harness(cmd => cmd === "21DF" ? "NO DATA" : sendReply(cmd));
  await h.run();
  const sample = h.samples[0];
  const marker = {timestamp:sample.timestamp+20, marker:"Tapahtuma 1", values:{}};
  const session = { mode:ECT_MODE, startedAt:sample.timestamp-10, samples:[marker, sample],
    calibrationId:ECT_CALIBRATION, note:"=1+1", appVersion:"test" };
  const csv = sessionToCsv(session);
  assert.equal(csv[0], "\uFEFF");
  const [head,row,mark] = csv.split("\r\n").map(s => s.split(";"));
  assert.deepEqual(head.slice(4,13), [
    "Engine Speed [rpm]","Accel Position [%]","Fuel Press [kPa]","Target Common Rail Pressure [kPa]",
    "Target Pump SCV Current [mA]","MAP [kPa]","Target Booster Pressure [kPa]","Actual Throttle Position [%]","MAF [g/s]"
  ]);
  assert.deepEqual(row.slice(1,4), ["10",String(sample.durationMs),"7"]);
  assert.deepEqual(row.slice(4,13), ["2000","14,45","50000","","1130,8","125","","-1","34,56"]);
  assert.equal(mark[13], "Tapahtuma 1");
  assert.equal(mark[1], "30");
  assert.ok(mark.slice(4,13).every(s => s === ""));
  assert.equal(row.length,head.length);
  assert.equal(row[head.indexOf("note")],"'=1+1");
  assert.equal(row[head.indexOf("21DF_raw")],"NO DATA");
  assert.deepEqual(row.slice(15,18), ["7E8","35360000","techstream-derived"]);
  assert.match(buildAiAnalysisPrompt(session), /SCV/);
  assert.equal(session.samples[0], marker);
  assert.equal(calculateSessionStats(session).railPressureTarget, undefined);
  assert.equal(calculateSessionStats(session).targetPumpScvCurrent.max, 1130.8);
});

test("drive panel defaults to ordinary recording, renders nine fields, removes stale values and escapes errors", t => {
  const dom = new JSDOM(readFileSync(new URL("../index.html",import.meta.url), "utf8"));
  globalThis.document = dom.window.document;
  t.after(() => { delete globalThis.document; dom.window.close(); });
  const el = id => document.getElementById(id);
  assert.equal(el("driveProfile").value, "normal");
  initEctPanel();
  updateEctPanel(false, false);
  assert.ok(el("driveProfileBox").classList.contains("hidden"));
  updateEctPanel(true, true);
  assert.ok(el("driveNormal").classList.contains("hidden"));
  assert.equal(el("ectFields").querySelectorAll("dt").length, 9);
  renderEctSample({values:expected, received:9, durationMs:160});
  assert.equal(el("ect-targetPumpScvCurrent").textContent, "1130,8");
  assert.match(el("ectStatus").textContent,/9\/9/);
  renderEctSample({values:{rpm:700}, received:1, durationMs:90, error:"<img src=x>"});
  assert.equal(el("ect-targetPumpScvCurrent").textContent, "–");
  assert.match(el("ectStatus").textContent,/1\/9/);
  assert.equal(el("ectErrors").querySelector("img"), null);
});

test("chart uses individual response times and breaks on missing data, not on event markers", () => {
  const map = ECT_FIELDS.find(d => d.id === "map");
  assert.deepEqual(ectChartPoints([
    { timestamp:0, values:{ map:80 }, offsets:{ "210B":70 } },
    { timestamp:120, marker:"M", values:{} },
    { timestamp:160, values:{ map:88 }, offsets:{ "210B":52, "010B":76 } },
    { timestamp:300, values:{ rpm:900 } },
    { timestamp:490, values:{ map:90 }, offsets:{ "010B":80 } }
  ], map), [
    { time:70, value:80, breakBefore:false }, { time:236, value:88, breakBefore:false },
    { time:570, value:90, breakBefore:true }
  ]);
});

test("native Classic disconnect errors end the attempted round without additional reads", async () => {
  const h = harness(cmd => cmd === "21DD" ? "__ERROR__Ei Bluetooth-yhteyttä" : sendReply(cmd));
  await assert.rejects(h.run(), /Bluetooth/);
  assert.deepEqual(h.commands.slice(-5), ["210C", "21DD", ...cleanup]);
  assert.equal(h.samples[0].connected, false);
  assert.equal(h.samples[0].received, 1);
});
