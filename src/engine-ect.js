// Separate, opt-in IS220d recording. Never register these reads in the
// normal live scheduler or expose a user-configurable ECU request.
import { IS220D_TARGET_IDENTITY_EVIDENCE } from "./vehicle-identity-evidence.js";

export const ECT_MODE = "is220d-engine-ect-v1";
export const ECT_CALIBRATION = IS220D_TARGET_IDENTITY_EVIDENCE.calibrationId;
const word = (b, i = 0) => b[i] * 256 + b[i + 1];
const signed = n => n >= 128 ? n - 256 : n;
const field = (id, name, short, unit, decimals, command, min, max, read) =>
  Object.freeze({ id, name, short, unit, decimals, command, min, max, read,
    ecu: "7E8", evidence: "techstream-derived", writable: false });

// EU Engine_P4 + ECM A8 01 + TSE R2. DD omits unsupported byte 2 in
// compact records. The full ECU layout includes that byte. Do not shift DF.
// Techstream truncates integer arithmetic BEFORE positioning the decimal.
export const ECT_FIELDS = Object.freeze([
  field("rpm", "Engine Speed", "Kierrosluku", "rpm", 0, "210C", 0, 8000, b => Math.trunc(word(b) / 4)),
  field("accelPosition", "Accel Position", "Kaasupoljin", "%", 2, "21DD", 0, 100, b => Math.trunc(b[1] * 625 / 16) / 100),
  field("railPressure", "Fuel Press", "Rail-paine", "kPa", 0, "2123", 0, 250000, b => word(b) * 10),
  field("railPressureTarget", "Target Common Rail Pressure", "Rail-paineen tavoite", "kPa", 0, "21DF", 0, 250000, b => word(b, 2) * 10),
  field("targetPumpScvCurrent", "Target Pump SCV Current", "SCV-virran tavoite", "mA", 1, "21DD", 0, 4000, b => Math.trunc(word(b, b.length - 5) * 5 / 4) / 10),
  field("map", "MAP", "Imusarjapaine", "kPa", 0, "210B", 1, 320, (b, mode01) => mode01 ? b[0] : Math.trunc(b[0] * 64 / 51)),
  field("boostPressureTarget", "Target Booster Pressure", "Ahtopaineen tavoite", "kPa", 2, "21DF", 0, 320, b => Math.trunc(word(b, 20) * 125 / 64) / 100),
  field("actualThrottlePosition", "Actual Throttle Position", "Imuläppä", "%", 0, "21DD", -5, 105, b => signed(b[b.length - 7])),
  field("maf", "MAF", "Ilmamassa", "g/s", 2, "2110", 0, 655.35, b => word(b) / 100)
]);

// Keep SCV, actual rail pressure, targets and MAP next to each other.
export const ECT_GROUPS = Object.freeze(["210C", "21DD", "2123", "21DF", "210B", "2110"]);
const sizes = { "210C": [2], "21DD": [9, 10], "2123": [2], "21DF": [22], "210B": [1], "2110": [2] };
const standard = Object.freeze({ "210C": "010C", "2123": "0123", "210B": "010B", "2110": "0110" });
const setup = ["ATE0", "ATL0", "ATSP6", "ATCAF1", "ATCFC1", "ATAL", "ATH1", "ATS0", "ATAT1", "ATST32", "ATSH7E0", "ATCRA7E8"];
const restore = ["ATCRA", "ATH0", "ATSH7E0"];
const compact = line => line.toUpperCase().replace(/[\s>]/g, "");
function linesOf(raw, command) {
  return String(raw || "").replace(/\0/g, "").replace(/SEARCHING\.{0,3}/gi, "")
    .split(/[\r\n]+/).map(compact).filter(s => s && s !== command);
}

function parseFrame(line) {
  // ATH1 is mandatory. Accept optional single-nibble DLC (ATD1).
  if (!/^7E8[0-9A-F]+$/.test(line)) throw Error("Vastaus ei ole moottorinohjaimelta 7E8");
  let hex = line.slice(3);
  if (hex.length % 2) {
    if (Number(hex[0]) !== (hex.length - 1) / 2) throw Error("Virheellinen DLC");
    hex = hex.slice(1);
  }
  if (!hex || hex.length > 16) throw Error("Virheellinen CAN-kehys");
  return hex.match(/../g).map(s => parseInt(s, 16));
}

function response(raw, command) {
  const lines = linesOf(raw, command);
  if (!lines.length || lines.includes("NODATA")) throw Error("NO DATA");
  const frames = lines.map(parseFrame);
  const [first, ...rest] = frames;
  let bytes;
  if (first[0] > 0 && first[0] <= 7 && !rest.length && first.length > first[0]) {
    bytes = first.slice(1, first[0] + 1);
  } else if (first[0] === 0x10 && first.length === 8 && first[1] >= 8 && first[1] <= 24) {
    const total = first[1];
    if (rest.length !== Math.ceil((total - 6) / 7)) throw Error("Puutteellinen ISO-TP-vastaus");
    bytes = first.slice(2);
    for (const [i, frame] of rest.entries()) {
      if (frame[0] !== 0x21 + i || frame.length - 1 < Math.min(7, total - bytes.length))
        throw Error("ISO-TP-kehys puuttuu tai järjestys on väärä");
      bytes.push(...frame.slice(1));
    }
    bytes.length = total;
  } else {
    throw Error("Virheellinen ISO-TP-pituus");
  }
  const service = parseInt(command.slice(0, 2), 16);
  if (bytes[0] === 0x7f && bytes[1] === service && bytes.length === 3)
    throw Error("NRC " + bytes[2].toString(16).toUpperCase().padStart(2, "0"));
  if (bytes[0] !== service + 0x40 || bytes[1] !== parseInt(command.slice(2), 16))
    throw Error("Väärä palvelu tai tunniste");
  return bytes.slice(2);
}

export function decodeEctGroup(command, raw) {
  const group = ECT_GROUPS.find(g => command === g || (standard[g] && command === standard[g]));
  if (!group) throw Error("Tuntematon Engine and ECT -lukuryhmä");
  const data = response(raw, command);
  if (!sizes[group].includes(data.length)) throw Error("Odottamaton datan pituus");
  const values = {};
  const invalid = [];
  for (const def of ECT_FIELDS) {
    if (def.command !== group) continue;
    const value = def.read(data, command !== group);
    if (Number.isFinite(value) && value >= def.min && value <= def.max) values[def.id] = value;
    else invalid.push(def.name);
  }
  return { values, invalid };
}

function checkCalibration(raw) {
  const body = response(raw, "0904");
  const id = String.fromCharCode(...body.slice(1)).replace(/[\0 ]+$/g, "");
  if (body[0] !== 1 || body.length !== 17 || id !== ECT_CALIBRATION)
    throw Error("Moottorinohjaimen kalibrointi ei vastaa IS220d-profiilia " + ECT_CALIBRATION);
}

// Only called by Elm327Client while it holds its queue exclusively. No
// untrusted strings, caller-selected headers or commands reach the wire.
export async function collectEngineEct({ send, stopped, aborted = stopped, onSample, onReady, now = Date.now, pause }) {
  const fallback = new Set();
  const configure = async command => {
    const result = await send(command, 1800);
    if (linesOf(result, command).join("") !== "OK") throw Error("Lukija hylkäsi asetuksen " + command);
  };
  let failure;
  try {
    for (const cmd of setup) {
      if (stopped()) break;
      await configure(cmd);
    }
    if (!stopped()) {
      checkCalibration(await send("0904", 3500));
      if (!stopped()) onReady?.();
    }
    let emptyCycles = 0;
    while (!stopped()) {
      const start = now();
      const values = {}, raw = {}, offsets = {}, errors = [];
      let disconnect;
      for (const group of ECT_GROUPS) {
        // A normal stop finishes the current row. A lost connection aborts now.
        if (aborted() || disconnect) break;
        let command = fallback.has(group) ? standard[group] : group;
        for (;;) {
          const attempted = command;
          try {
            raw[command] = await send(command, 1600);
            const decoded = decodeEctGroup(command, raw[command]);
            Object.assign(values, decoded.values);
            if (decoded.invalid.length) errors.push(command + " alueen ulkopuolella " + decoded.invalid.join(", "));
            break;
          } catch (e) {
            raw[command] ??= e.raw || e.partialRaw || "";
            if (standard[group] && command === group && !aborted() &&
                (/NO\s*DATA/i.test(raw[command]) || /^NRC (11|12|31)$/.test(e.message))) {
              fallback.add(group);
              command = standard[group];
              continue;
            }
            errors.push(command + " " + e.message);
            if (/socket|katke|suljettu|closed|disconnect|not connected|ei (BLE|Bluetooth)-yhteyttä|aikakatkaisu|timed? ?out|timeout/i.test(e.message)) disconnect = e;
            break;
          } finally {
            // Measured arrival times are exported relative to the start of this round.
            offsets[attempted] = Math.max(0, now() - start);
          }
        }
      }
      const received = Object.keys(values).length;
      if (Object.keys(raw).length) {
        if (aborted() && Object.keys(raw).length < ECT_GROUPS.length) errors.push("Pysäytetty kesken kierroksen");
        await onSample({ timestamp: start, durationMs: Math.max(0, now() - start), values,
          raw, offsets, received, connected: !disconnect, error: errors.join(" | ") });
      }
      if (disconnect) throw disconnect;
      emptyCycles = received ? 0 : emptyCycles + 1;
      if (emptyCycles >= 3) throw Error("Kolme kierrosta ilman arvoja. Tarkista yhteys ja avaa Ajot.");
      if (!stopped()) await pause(15);
    }
  } catch (e) {
    failure = e;
  } finally {
    for (const cmd of restore) {
      try { await configure(cmd); }
      catch { failure ||= Error("Lukijan palautus epäonnistui. Yhdistä uudelleen."); }
    }
  }
  if (failure) throw failure;
}

export function ectChartPoints(samples, def) {
  const points = [];
  let gap = false;
  for (const sample of samples) {
    if (sample.marker) continue;
    const value = sample.values[def.id];
    if (!Number.isFinite(value)) { gap = true; continue; }
    const offsets = sample.offsets || {};
    const delay = offsets[standard[def.command]] ?? offsets[def.command] ?? 0;
    points.push({ time: sample.timestamp + delay, value, breakBefore: gap });
    gap = false;
  }
  return points;
}

export function engineEctCsv(session) {
  const cmdList = [...ECT_GROUPS, ...Object.values(standard)];
  const quote = value => {
    if (typeof value === "number") return Number.isFinite(value) ? String(value).replace(".", ",") : "";
    const s = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
    const cell = /^[=+@-]/.test(s) ? "'" + s : s;
    return /[;"]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell;
  };
  const line = cells => cells.map(quote).join(";");
  const header = ["timestamp_utc", "elapsed_ms", "cycle_ms", "received", ...ECT_FIELDS.map(f => f.name + " [" + f.unit + "]"),
    "marker", "error", "ecu", "calibration_id", "evidence", "app_version", "note",
    ...cmdList.flatMap(c => [c + "_rx_ms", c + "_raw"])];
  const rows = [line(header)];
  // A marker can arrive after a cycle starts but before its final ECU reply.
  for (const s of [...session.samples].sort((a, b) => a.timestamp - b.timestamp)) {
    rows.push(line([new Date(s.timestamp).toISOString(), s.timestamp - session.startedAt, s.durationMs, s.received,
      ...ECT_FIELDS.map(f => s.values[f.id]), s.marker, s.error, "7E8", session.calibrationId, "techstream-derived",
      session.appVersion, session.note, ...cmdList.flatMap(c => [s.offsets?.[c], s.raw?.[c]])]));
  }
  return "\uFEFF" + rows.join("\r\n");
}
