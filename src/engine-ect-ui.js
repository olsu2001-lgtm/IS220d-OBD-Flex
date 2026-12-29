import { ECT_FIELDS } from "./engine-ect.js";

const element = id => document.getElementById(id);
export function initEctPanel() {
  const list = element("ectFields");
  for (const def of ECT_FIELDS) {
    const row = document.createElement("div");
    // All labels are constants. No adapter text is inserted as HTML.
    row.innerHTML = `<dt>${def.short}<span lang="en">${def.name}</span></dt><dd><span id="ect-${def.id}">–</span> <small>${def.unit}</small></dd>`;
    list.append(row);
  }
}

export function updateEctPanel(selected, enabled) {
  element("driveProfileBox").classList.toggle("hidden", !enabled);
  element("driveNormal").classList.toggle("hidden", selected);
  for (const id of ["ectInfo", "ectResults"]) element(id).classList.toggle("hidden", !selected);
}

export function renderEctSample(sample) {
  for (const def of ECT_FIELDS) {
    const n = sample?.values[def.id];
    element("ect-" + def.id).textContent = Number.isFinite(n) ? n.toFixed(def.decimals).replace(".", ",") : "–";
  }
  element("ectCycle").textContent = sample ? `${sample.durationMs} ms / kierros` : "Odottaa mittausta";
  element("ectErrors").textContent = sample?.error || "";
  if (sample) {
    const status = sample.received === 9 ? "9/9 arvoa saatu" :
      `${sample.received}/9 arvoa saatu. Puuttuvat arvot jäävät CSV:ssä tyhjiksi.`;
    if (element("ectStatus").textContent !== status) element("ectStatus").textContent = status;
  }
}
