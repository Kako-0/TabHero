// Suíte de qualidade do analisador (spec 08).
//   yarn quality                  → faixas do dataset (quality/dataset/<id>/audio.wav)
//   yarn quality a.wav b.wav ...  → arquivos avulsos (não precisam estar no dataset)
// Implementado: estabilidade (§Estabilidade). Pendente: métricas contra onsets anotados.
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addComparison,
  emptyComparison,
  evaluateStability,
  PERTURBATIONS,
  rates,
  STABILITY_GOALS,
  type Comparison,
  type TrackStability,
} from "./stability";
import { loadWavMono } from "./wav";

const here = dirname(fileURLToPath(import.meta.url));
const datasetDir = join(here, "dataset");
const reportPath = join(here, "report.md");

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const fromDataset = files.length === 0;

const tracks: { id: string; path: string }[] = fromDataset
  ? readdirSync(datasetDir)
      .filter((name) => statSync(join(datasetDir, name)).isDirectory())
      .map((id) => ({ id, path: join(datasetDir, id, "audio.wav") }))
      .filter((t) => existsSync(t.path))
  : files.map((path) => ({ id: basename(path), path }));

if (tracks.length === 0) {
  console.log("[TabHero] quality: dataset vazio (passe arquivos .wav para rodar avulso)");
  process.exit(0);
}

const results: { id: string; r: TrackStability }[] = [];
for (const t of tracks) {
  const t0 = performance.now();
  const { signal, sr } = loadWavMono(t.path);
  const r = evaluateStability(signal, sr);
  results.push({ id: t.id, r });
  const s = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`[TabHero] quality: ${t.id} (${r.dur.toFixed(0)}s, ${r.refNotes} notas) em ${s}s`);
}

const pct = (x: number) => (Number.isNaN(x) ? "—" : `${(x * 100).toFixed(1)}%`);
const ms = (x: number) => (Number.isNaN(x) ? "—" : `${x.toFixed(1)}`);
const row = (name: string, c: Comparison) => {
  const r = rates(c);
  return `| ${name} | ${c.ref} | ${c.test} | ${pct(r.f1)} | ${pct(r.lane)} | ${pct(r.laneLate)} | ${ms(r.dtMs)} |`;
};
const header = [
  "| Variação | Notas ref | Notas var | F1 notas | Mesma pista | Mesma pista (após reaquecer) | \\|Δt\\| médio (ms) |",
  "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
];

const lines: string[] = [
  "# Relatório de qualidade (spec 08)",
  "",
  `Gerado em ${new Date().toISOString()}. Fonte: ${fromDataset ? "dataset" : "arquivos avulsos"}.`,
  "",
  "## Estabilidade",
  "",
  `Metas: F1 de notas ≥ ${pct(STABILITY_GOALS.f1)} e mesma pista ≥ ${pct(STABILITY_GOALS.lane)} (agregado, por variação).`,
  "",
  ...PERTURBATIONS.map((p) => `- \`${p.id}\`: ${p.desc}`),
  "",
  "### Agregado",
  "",
  ...header,
];

const failures: string[] = [];
const aggregate: string[] = [];
for (const p of PERTURBATIONS) {
  const acc = emptyComparison();
  for (const { r } of results) addComparison(acc, r.byPerturbation[p.id]!);
  aggregate.push(row(p.id, acc));
  const r = rates(acc);
  if (r.f1 < STABILITY_GOALS.f1) failures.push(`${p.id}: F1 ${pct(r.f1)}`);
  if (r.lane < STABILITY_GOALS.lane) failures.push(`${p.id}: mesma pista ${pct(r.lane)}`);
}

lines.push(...aggregate);
for (const { id, r } of results) {
  lines.push("", `### ${id}`, "", ...header);
  for (const p of PERTURBATIONS) lines.push(row(p.id, r.byPerturbation[p.id]!));
}
lines.push("");

writeFileSync(reportPath, lines.join("\n"));
console.log(["", ...header, ...aggregate].join("\n"));
console.log(`[TabHero] quality: relatório em ${reportPath}`);

if (failures.length > 0) {
  console.log(`[TabHero] quality: metas de estabilidade violadas:\n  ${failures.join("\n  ")}`);
  // Só o dataset (CI) falha; arquivos avulsos são exploração.
  if (fromDataset) process.exit(1);
}
