/**
 * Dashboard de métricas: visão geral, evolução, cruzamentos e variantes de todas
 * as revisões registradas.
 *
 * As contas vêm prontas do servidor (`core/stats.ts`); aqui só há apresentação.
 * Todo percentual aparece com a contagem, e dado inexistente é "sem dado".
 */

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { api } from "./utils/api";
import { DISCARD_REASON_LABELS } from "./utils/constants";
import { formatRunTime } from "./utils/format";
import type {
	CostTrend,
	CrossTab,
	Dimension,
	DrillFinding,
	PartialSum,
	StatsFilter,
	StatsPayload,
	Tally,
	TallyRow,
} from "./utils/stats-types";

type View = "overview" | "evolution" | "cross" | "variants";

const VIEWS: { id: View; label: string }[] = [
	{ id: "overview", label: "Visão geral" },
	{ id: "evolution", label: "Evolução" },
	{ id: "cross", label: "Cruzamentos" },
	{ id: "variants", label: "Variantes" },
];

const DIMENSION_LABELS: Record<Dimension, string> = {
	severity: "Severidade",
	decision: "Decisão",
	reason: "Motivo do descarte",
	verdict: "Veredito do verificador",
	rule: "Regra",
	watchdog: "Watchdog",
	area: "Área do código",
	pr: "PR",
	repo: "Repositório",
	version: "Versão do houndsman",
	model: "Modelo",
	by: "Quem decidiu",
};

const DIMENSIONS = Object.keys(DIMENSION_LABELS) as Dimension[];

const SEVERITY_TEXT: Record<string, string> = {
	blocking: "Bloqueante",
	attention: "Atenção",
	suggestion: "Sugestão",
	nit: "Nit",
};

const REASON_TEXT: Record<string, string> = DISCARD_REASON_LABELS;

/** Rótulo de severidade ou de motivo; os demais valores saem como estão. */
function labelOf(value: string): string {
	return SEVERITY_TEXT[value] ?? REASON_TEXT[value] ?? value;
}

type Where = Partial<Record<Dimension, string>>;
type Drill = { title: string; where: Where };

function queryOf(values: Record<string, string | undefined>): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(values)) {
		if (value) params.set(key, value);
	}
	const text = params.toString();
	return text ? `?${text}` : "";
}

function percent(rate: number): string {
	return `${Math.round(rate * 100)}%`;
}

function minutes(ms: number): string {
	const total = Math.round(ms / 60_000);
	return total < 60 ? `${total} min` : `${Math.floor(total / 60)} h ${total % 60} min`;
}

/** Custo da revisão; feita por agente, só a preparação passa pelo houndsman. */
function Cost({ row }: { row: { costUsd?: number; preparationCostUsd?: number } }) {
	if (row.costUsd !== undefined) return <>${row.costUsd.toFixed(2)}</>;
	if (row.preparationCostUsd === undefined) return "sem dado";
	return (
		<>
			${row.preparationCostUsd.toFixed(3)}
			<div class="st-muted">só preparação; agente não medido</div>
		</>
	);
}

/** Percentual sempre acompanhado da contagem e do aviso de amostra pequena. */
function Rate({ tally }: { tally: Tally }) {
	if (tally.rate === null) return <span class="st-muted">sem decisão</span>;
	return (
		<span class="st-rate">
			<strong>{percent(tally.rate)}</strong>{" "}
			<span class="st-muted">
				{tally.accepted}/{tally.accepted + tally.ignored}
			</span>
			{tally.smallSample && (
				<span
					class="st-small"
					title="Menos de 10 achados decididos: o percentual oscila demais para sustentar conclusão"
				>
					amostra pequena
				</span>
			)}
		</span>
	);
}

function tallyText(tally: Tally): string {
	const rate =
		tally.rate === null ? "sem decisão" : `${percent(tally.rate)} de aceitação`;
	return `${tally.accepted} aceitos · ${tally.ignored} ignorados · ${tally.pending} pendentes · ${rate}`;
}

/** Barra empilhada das decisões; o comprimento é proporcional a `max`. */
function DecisionBar({ tally, max }: { tally: Tally; max: number }) {
	const width = max === 0 ? 0 : (tally.total / max) * 100;
	return (
		<span class="st-track" title={tallyText(tally)}>
			<span class="st-bar" style={`width:${width}%`}>
				{tally.accepted > 0 && (
					<span class="st-seg accepted" style={`flex:${tally.accepted}`} />
				)}
				{tally.ignored > 0 && (
					<span class="st-seg ignored" style={`flex:${tally.ignored}`} />
				)}
				{tally.pending > 0 && (
					<span class="st-seg pending" style={`flex:${tally.pending}`} />
				)}
			</span>
		</span>
	);
}

function Legend() {
	return (
		<div class="st-legend">
			<span>
				<i class="st-key accepted" /> Aceitos
			</span>
			<span>
				<i class="st-key ignored" /> Ignorados
			</span>
			<span>
				<i class="st-key pending" /> Pendentes
			</span>
		</div>
	);
}

function Tile({
	label,
	value,
	note,
}: {
	label: string;
	value: ComponentChildren;
	note?: ComponentChildren;
}) {
	return (
		<div class="st-tile">
			<span class="st-tile-label">{label}</span>
			<span class="st-tile-value">{value}</span>
			{note && <span class="st-tile-note">{note}</span>}
		</div>
	);
}

function signed(variation: number): string {
	const value = Math.round(variation * 100);
	return `${value > 0 ? "+" : ""}${value}%`;
}

const DIRECTION_TEXT = {
	up: "▲ mais caro",
	down: "▼ mais barato",
	stable: "● estável",
} as const;

/** "Está mais caro ou mais barato?", com a amostra que sustenta a resposta. */
function trendNote(cost: CostTrend): string {
	if (cost.direction === null || cost.variation === null) {
		return "sem PR anterior do mesmo tamanho";
	}
	return (
		`${DIRECTION_TEXT[cost.direction]} (${signed(cost.variation)})` +
		(cost.smallSample ? " · amostra pequena" : "")
	);
}

/** Custo por mil linhas, PR a PR, contra as anteriores do mesmo tamanho. */
function CostEvolution({ cost }: { cost: CostTrend }) {
	const max = Math.max(0, ...cost.points.map((point) => point.costPerKLine));
	return (
		<section class="st-card">
			<h3>Custo por mil linhas alteradas</h3>
			{cost.points.length === 0 ? (
				<p class="st-muted">Nenhuma PR com custo e linhas registrados.</p>
			) : (
				<>
					<p class="st-muted">
						{trendNote(cost)}
						{cost.variation !== null &&
							`: últimas ${cost.compared} PRs contra as anteriores do mesmo tamanho.`}
					</p>
					<div class="st-scroll">
						<div class="st-columns">
							{cost.points.map((point) => (
								<div
									key={point.key}
									class="st-column static"
									title={`${point.label} (${point.repo}) · ${formatRunTime(point.finishedAt)} · $${point.costUsd.toFixed(3)} em ${point.changedLines.toLocaleString("pt-BR")} linhas · faixa: ${point.band}`}
								>
									<span class="st-column-plot">
										<span class="st-num">
											${point.costPerKLine.toFixed(2)}
										</span>
										<span
											class="st-stack"
											style={`height:${(point.costPerKLine / max) * 100}%`}
										>
											<span class="st-seg neutral" style="flex:1" />
										</span>
									</span>
									<span class="st-column-rate">
										{point.variation === null
											? "—"
											: signed(point.variation)}
									</span>
									<span class="st-column-label">
										{point.changedLines.toLocaleString("pt-BR")}{" "}
										linhas
										<br />
										{point.label}
									</span>
								</div>
							))}
						</div>
					</div>
					<p class="st-muted">
						O percentual compara a PR com as anteriores da mesma faixa de
						tamanho; o traço indica a primeira da faixa. PR pequena custa mais
						por linha porque toda revisão tem um custo fixo.
					</p>
					<div class="st-scroll">
						<table class="st-table">
							<thead>
								<tr>
									<th>Tamanho da PR</th>
									<th class="st-num">PRs</th>
									<th class="st-num">Média por mil linhas</th>
									<th class="st-num">Última PR</th>
								</tr>
							</thead>
							<tbody>
								{cost.bands.map((band) => (
									<tr key={band.band}>
										<td>{band.band}</td>
										<td class="st-num">{band.prs}</td>
										<td class="st-num">
											${band.perKLine.toFixed(3)}
										</td>
										<td class="st-num">${band.last.toFixed(3)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</>
			)}
		</section>
	);
}

function partialNote(sum: PartialSum): string {
	return sum.known === sum.of
		? `${sum.of} PRs`
		: `${sum.known} de ${sum.of} PRs com dado`;
}

/** Tabela de contagem por valor, com barra e clique para abrir os achados. */
function TallyTable({
	title,
	rows,
	dimension,
	onDrill,
	extra,
}: {
	title: string;
	rows: TallyRow[];
	dimension: Dimension;
	onDrill: (drill: Drill) => void;
	extra?: Where;
}) {
	const max = Math.max(0, ...rows.map((row) => row.total));
	return (
		<section class="st-card">
			<h3>{title}</h3>
			{rows.length === 0 && <p class="st-muted">Nada no recorte.</p>}
			{rows.map((row) => {
				const label = labelOf(row.label);
				return (
					<button
						type="button"
						key={row.key}
						class="st-row"
						title={`${label}: ${tallyText(row)}. Abrir achados`}
						onClick={() =>
							onDrill({
								title: `${title}: ${label}`,
								where: { ...extra, [dimension]: row.key },
							})
						}
					>
						<span class="st-row-label">{label}</span>
						<DecisionBar tally={row} max={max} />
						<span class="st-num">{row.total}</span>
					</button>
				);
			})}
		</section>
	);
}

function Overview({
	stats,
	onDrill,
}: {
	stats: StatsPayload;
	onDrill: (drill: Drill) => void;
}) {
	const { overview } = stats;
	const { findings, cost, durationMs } = overview;
	const removed = overview.removed.reduce((sum, item) => sum + item.count, 0);
	const removedMax = Math.max(0, ...overview.removed.map((item) => item.count));
	const rowMax = Math.max(0, ...overview.rows.map((row) => row.total));
	return (
		<>
			<div class="st-tiles">
				<Tile
					label="Aceitação"
					value={findings.rate === null ? "—" : percent(findings.rate)}
					note={
						findings.rate === null
							? "nenhum achado decidido"
							: `${findings.accepted} de ${findings.accepted + findings.ignored} decididos${findings.smallSample ? " · amostra pequena" : ""}`
					}
				/>
				<Tile
					label="Achados na triagem"
					value={findings.total}
					note={`${findings.pending} pendentes`}
				/>
				<Tile
					label="Retirados antes da triagem"
					value={removed}
					note="pelo próprio houndsman"
				/>
				<Tile
					label="PRs"
					value={overview.prs}
					note={`${overview.runs} execuções`}
				/>
				<Tile
					label="Custo"
					value={cost.value === null ? "sem dado" : `$${cost.value.toFixed(2)}`}
					note={partialNote(cost)}
				/>
				<Tile
					label="Custo por mil linhas"
					value={
						stats.evolution.cost.perKLine === null
							? "sem dado"
							: `$${stats.evolution.cost.perKLine.toFixed(2)}`
					}
					note={trendNote(stats.evolution.cost)}
				/>
				<Tile
					label="Tempo de revisão"
					value={
						durationMs.value === null ? "sem dado" : minutes(durationMs.value)
					}
					note={partialNote(durationMs)}
				/>
			</div>
			<Legend />
			<div class="st-grid">
				<TallyTable
					title="Por severidade"
					rows={overview.bySeverity}
					dimension="severity"
					onDrill={onDrill}
				/>
				<TallyTable
					title="Motivo dos ignorados"
					rows={overview.byReason}
					dimension="reason"
					extra={{ decision: "ignore" }}
					onDrill={onDrill}
				/>
				<section class="st-card">
					<h3>Retirados antes da triagem</h3>
					{overview.removed.length === 0 && (
						<p class="st-muted">Nada no recorte.</p>
					)}
					{overview.removed.map((item) => (
						<div class="st-row static" key={item.reason}>
							<span class="st-row-label">{item.reason}</span>
							<span class="st-track">
								<span
									class="st-bar"
									style={`width:${(item.count / removedMax) * 100}%`}
								>
									<span class="st-seg neutral" style="flex:1" />
								</span>
							</span>
							<span class="st-num">{item.count}</span>
						</div>
					))}
				</section>
			</div>
			<section class="st-card">
				<h3>PRs</h3>
				<div class="st-scroll">
					<table class="st-table">
						<thead>
							<tr>
								<th>PR</th>
								<th class="st-wide">Decisões</th>
								<th class="st-num">Achados</th>
								<th>Aceitação</th>
								<th class="st-num">Retirados</th>
								<th class="st-num">Linhas</th>
								<th class="st-num">Custo</th>
								<th>Versão</th>
								<th>Finalizada</th>
							</tr>
						</thead>
						<tbody>
							{overview.rows.map((row) => (
								<tr key={row.key}>
									<td>
										<button
											type="button"
											class="st-link"
											onClick={() =>
												onDrill({
													title: row.label,
													where: { pr: row.key },
												})
											}
										>
											{row.label}
										</button>
										<div class="st-muted">
											{row.repo}
											{row.runs > 1 && ` · ${row.runs} execuções`}
											{row.variantOnly &&
												` · só a variante ${row.variant}`}
											{row.reconstructed && " · reconstruída"}
										</div>
									</td>
									<td>
										<DecisionBar tally={row} max={rowMax} />
									</td>
									<td class="st-num">{row.total}</td>
									<td>
										<Rate tally={row} />
									</td>
									<td class="st-num">{row.removed}</td>
									<td class="st-num">
										{row.changedLines?.toLocaleString("pt-BR") ??
											"sem dado"}
									</td>
									<td
										class="st-num"
										title={
											row.preparationCostUsd === undefined
												? "sem o custo da preparação"
												: `inclui $${row.preparationCostUsd.toFixed(3)} de preparação`
										}
									>
										<Cost row={row} />
										{row.costPerKLine !== undefined && (
											<div class="st-muted">
												${row.costPerKLine.toFixed(2)}/mil linhas
											</div>
										)}
									</td>
									<td>{row.version ?? "sem dado"}</td>
									<td>{formatRunTime(row.finishedAt)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
		</>
	);
}

const CHANGE_TEXT = {
	version: "versão",
	model: "modelo",
	config: "configuração",
} as const;

function Evolution({
	stats,
	onDrill,
}: {
	stats: StatsPayload;
	onDrill: (drill: Drill) => void;
}) {
	const { timeline, versions, cost } = stats.evolution;
	const max = Math.max(1, ...timeline.map((point) => point.total));
	if (timeline.length === 0) return <p class="empty">Nada no recorte.</p>;
	return (
		<>
			<section class="st-card">
				<h3>Achados por PR, da mais antiga para a mais recente</h3>
				<Legend />
				<div class="st-scroll">
					<div class="st-columns">
						{timeline.map((point) => (
							<button
								type="button"
								key={point.key}
								class={`st-column${point.changed.length > 0 ? " changed" : ""}`}
								title={`${point.label} (${point.repo}) · ${formatRunTime(point.finishedAt)} · ${tallyText(point)}`}
								onClick={() =>
									onDrill({
										title: point.label,
										where: { pr: point.key },
									})
								}
							>
								<span class="st-change">
									{point.changed.length > 0 &&
										`mudou ${point.changed.map((item) => CHANGE_TEXT[item]).join(" e ")}`}
								</span>
								<span class="st-column-plot">
									<span class="st-num">{point.total}</span>
									<span
										class="st-stack"
										style={`height:${(point.total / max) * 100}%`}
									>
										{point.pending > 0 && (
											<span
												class="st-seg pending"
												style={`flex:${point.pending}`}
											/>
										)}
										{point.ignored > 0 && (
											<span
												class="st-seg ignored"
												style={`flex:${point.ignored}`}
											/>
										)}
										{point.accepted > 0 && (
											<span
												class="st-seg accepted"
												style={`flex:${point.accepted}`}
											/>
										)}
									</span>
								</span>
								<span class="st-column-rate">
									{point.rate === null ? "—" : percent(point.rate)}
								</span>
								<span class="st-column-label">{point.label}</span>
							</button>
						))}
					</div>
				</div>
				<p class="st-muted">
					O percentual abaixo de cada coluna é a aceitação da PR; o traço indica
					que nada foi decidido.
				</p>
			</section>
			<CostEvolution cost={cost} />
			<section class="st-card">
				<h3>Por versão do houndsman</h3>
				<p class="st-muted">
					Cada PR conta uma vez por versão, só com o que aquela versão reportou.
				</p>
				<div class="st-scroll">
					<table class="st-table">
						<thead>
							<tr>
								<th>Versão</th>
								<th>Desde</th>
								<th class="st-num">PRs</th>
								<th class="st-num">Achados</th>
								<th class="st-num">Achados por PR</th>
								<th class="st-num">Custo por mil linhas</th>
								<th>Aceitação</th>
							</tr>
						</thead>
						<tbody>
							{versions.map((point) => (
								<tr key={point.version}>
									<td>{point.version}</td>
									<td>{formatRunTime(point.firstAt)}</td>
									<td class="st-num">{point.prs}</td>
									<td class="st-num">{point.total}</td>
									<td class="st-num">{point.perPr.toFixed(1)}</td>
									<td class="st-num">
										{point.costPerKLine === null
											? "sem dado"
											: `$${point.costPerKLine.toFixed(2)}`}
									</td>
									<td>
										<Rate tally={point} />
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
		</>
	);
}

function DimensionSelect({
	label,
	value,
	onChange,
}: {
	label: string;
	value: Dimension;
	onChange: (value: Dimension) => void;
}) {
	return (
		<label class="st-field">
			<span>{label}</span>
			<select
				value={value}
				onChange={(event) =>
					onChange((event.target as HTMLSelectElement).value as Dimension)
				}
			>
				{DIMENSIONS.map((item) => (
					<option key={item} value={item}>
						{DIMENSION_LABELS[item]}
					</option>
				))}
			</select>
		</label>
	);
}

function Cross({
	filter,
	onDrill,
}: {
	filter: StatsFilter;
	onDrill: (drill: Drill) => void;
}) {
	const [row, setRow] = useState<Dimension>("rule");
	const [column, setColumn] = useState<Dimension>("decision");
	const [table, setTable] = useState<CrossTab | null>(null);
	const [error, setError] = useState("");
	useEffect(() => {
		let current = true;
		api<CrossTab>(`/api/stats/cross${queryOf({ ...filter, row, column })}`)
			.then((result) => {
				if (!current) return;
				setTable(result);
				setError("");
			})
			.catch((err) => current && setError(String(err)));
		return () => {
			current = false;
		};
	}, [filter, row, column]);
	const max = Math.max(
		1,
		...Object.values(table?.cells ?? {}).flatMap((cells) =>
			Object.values(cells).map((cell) => cell.total),
		),
	);
	const text = labelOf;
	return (
		<section class="st-card">
			<div class="st-fields">
				<DimensionSelect label="Linhas" value={row} onChange={setRow} />
				<DimensionSelect label="Colunas" value={column} onChange={setColumn} />
			</div>
			{error && <p class="error">{error}</p>}
			{table && table.rows.length === 0 && <p class="st-muted">Nada no recorte.</p>}
			{table && table.rows.length > 0 && (
				<div class="st-scroll">
					<table class="st-table st-cross">
						<thead>
							<tr>
								<th>{DIMENSION_LABELS[row]}</th>
								{table.columns.map((item) => (
									<th key={item.key}>{text(item.label)}</th>
								))}
								<th class="st-num">Total</th>
								<th>Aceitação</th>
							</tr>
						</thead>
						<tbody>
							{table.rows.map((line) => (
								<tr key={line.key}>
									<th scope="row">{text(line.label)}</th>
									{table.columns.map((item) => {
										const cell = table.cells[line.key]?.[item.key];
										return (
											<td key={item.key}>
												{cell ? (
													<button
														type="button"
														class="st-cell"
														style={`--heat:${Math.round((cell.total / max) * 60)}%`}
														title={`${text(line.label)} × ${text(item.label)}: ${tallyText(cell)}. Abrir achados`}
														onClick={() =>
															onDrill({
																title: `${text(line.label)} × ${text(item.label)}`,
																where: {
																	[row]: line.key,
																	[column]: item.key,
																},
															})
														}
													>
														{cell.total}
													</button>
												) : (
													<span class="st-zero">0</span>
												)}
											</td>
										);
									})}
									<td class="st-num">{line.total}</td>
									<td>
										<Rate tally={line} />
									</td>
								</tr>
							))}
						</tbody>
						<tfoot>
							<tr>
								<th scope="row">Total</th>
								{table.columns.map((item) => (
									<td class="st-num" key={item.key}>
										{item.total}
									</td>
								))}
								<td class="st-num">{table.total.total}</td>
								<td>
									<Rate tally={table.total} />
								</td>
							</tr>
						</tfoot>
					</table>
				</div>
			)}
		</section>
	);
}

function Variants({ stats }: { stats: StatsPayload }) {
	if (stats.variants.length === 0) {
		return <p class="empty">Nenhuma PR com mais de uma variante no recorte.</p>;
	}
	return (
		<>
			<p class="st-muted">
				Variantes da mesma PR, lado a lado. Elas não entram nos totais das outras
				telas. Para ver quais achados mudaram, use <code>houndsman compare</code>.
			</p>
			{stats.variants.map((group) => {
				const max = Math.max(0, ...group.variants.map((item) => item.total));
				return (
					<section class="st-card" key={group.key}>
						<h3>
							{group.label} <span class="st-muted">{group.repo}</span>
						</h3>
						<div class="st-scroll">
							<table class="st-table">
								<thead>
									<tr>
										<th>Variante</th>
										<th class="st-wide">Decisões</th>
										<th class="st-num">Achados</th>
										<th>Aceitação</th>
										<th class="st-num">Custo</th>
										<th>Versão</th>
										<th>Finalizada</th>
									</tr>
								</thead>
								<tbody>
									{group.variants.map((item) => (
										<tr key={item.slug}>
											<td>
												{item.variant}
												{!item.sameCommit && (
													<div class="st-muted">
														revisou outro commit
													</div>
												)}
											</td>
											<td>
												<DecisionBar tally={item} max={max} />
											</td>
											<td class="st-num">{item.total}</td>
											<td>
												<Rate tally={item} />
											</td>
											<td class="st-num">
												<Cost row={item} />
											</td>
											<td>{item.version ?? "sem dado"}</td>
											<td>{formatRunTime(item.finishedAt)}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</section>
				);
			})}
		</>
	);
}

const DECISION_TEXT: Record<string, string> = {
	execute: "Aceito",
	ignore: "Ignorado",
	pending: "Pendente",
};

function DrillPanel({
	drill,
	filter,
	onClose,
}: {
	drill: Drill;
	filter: StatsFilter;
	onClose: () => void;
}) {
	const [items, setItems] = useState<DrillFinding[] | null>(null);
	const [error, setError] = useState("");
	useEffect(() => {
		let current = true;
		setItems(null);
		const where = Object.fromEntries(
			Object.entries(drill.where).map(([key, value]) => [`in.${key}`, value]),
		);
		api<{ findings: DrillFinding[] }>(
			`/api/stats/findings${queryOf({ ...filter, ...where })}`,
		)
			.then((result) => current && setItems(result.findings))
			.catch((err) => current && setError(String(err)));
		return () => {
			current = false;
		};
	}, [drill, filter]);
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<aside class="st-drill" aria-label={`Achados: ${drill.title}`}>
			<header>
				<h3>
					{drill.title}
					{items && <span class="st-muted"> {items.length} achado(s)</span>}
				</h3>
				<button type="button" class="btn" onClick={onClose}>
					Fechar
				</button>
			</header>
			{error && <p class="error">{error}</p>}
			{!items && !error && <p class="st-muted">Carregando…</p>}
			<div class="st-drill-list">
				{items?.map((item) => (
					<article key={`${item.repoKey}|${item.slug}|${item.key}`}>
						<div class="st-muted">
							{item.severity
								? (SEVERITY_TEXT[item.severity] ?? item.severity)
								: "sem dado"}{" "}
							· {DECISION_TEXT[item.decision] ?? item.decision}
							{item.reason && ` (${labelOf(item.reason)})`} · {item.pr}
						</div>
						<p>{item.message ?? "sem texto registrado"}</p>
						<code>
							{item.file}
							{item.line === undefined ? "" : `:${item.line}`}
						</code>
						{item.comment && <blockquote>{item.comment}</blockquote>}
					</article>
				))}
			</div>
		</aside>
	);
}

function FilterSelect({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value?: string;
	options: { key: string; label: string }[];
	onChange: (value: string | undefined) => void;
}) {
	return (
		<label class="st-field">
			<span>{label}</span>
			<select
				value={value ?? ""}
				onChange={(event) =>
					onChange((event.target as HTMLSelectElement).value || undefined)
				}
			>
				<option value="">Todos</option>
				{options.map((item) => (
					<option key={item.key} value={item.key}>
						{item.label}
					</option>
				))}
			</select>
		</label>
	);
}

function DateField({
	label,
	value,
	onChange,
}: {
	label: string;
	value?: string;
	onChange: (value: string | undefined) => void;
}) {
	return (
		<label class="st-field">
			<span>{label}</span>
			<input
				type="date"
				value={value ?? ""}
				onChange={(event) =>
					onChange((event.target as HTMLInputElement).value || undefined)
				}
			/>
		</label>
	);
}

export function StatsPanel() {
	const [filter, setFilter] = useState<StatsFilter>({});
	const [view, setView] = useState<View>("overview");
	const [stats, setStats] = useState<StatsPayload | null>(null);
	const [drill, setDrill] = useState<Drill | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		let current = true;
		api<StatsPayload>(`/api/stats${queryOf(filter)}`)
			.then((result) => {
				if (!current) return;
				setStats(result);
				setError("");
			})
			.catch((err) => current && setError(String(err)));
		return () => {
			current = false;
		};
	}, [filter]);

	const change = (patch: Partial<StatsFilter>) =>
		setFilter((before) => ({ ...before, ...patch }));
	const closeDrill = useCallback(() => setDrill(null), []);
	const plain = (values: string[]) => values.map((key) => ({ key, label: key }));
	const prs = (stats?.facets.prs ?? []).filter(
		(pr) => !filter.repo || pr.repoKey === filter.repo,
	);
	const filtered = Object.values(filter).some(Boolean);

	return (
		<main class="main">
			<header class="topbar">
				<div class="segmented">
					{VIEWS.map((item) => (
						<button
							type="button"
							key={item.id}
							class={`seg-btn${view === item.id ? " active" : ""}`}
							onClick={() => setView(item.id)}
						>
							<span class="seg-label">{item.label}</span>
						</button>
					))}
				</div>
			</header>
			<div class="content st">
				<div class="page-header">
					<div class="page-header-text">
						<h1 class="page-title">Métricas das revisões</h1>
						<p class="page-sub">
							Cada PR conta uma vez, pela última execução finalizada da
							variante principal.
						</p>
					</div>
				</div>
				<div class="st-fields">
					<FilterSelect
						label="Repositório"
						value={filter.repo}
						options={stats?.facets.repos ?? []}
						onChange={(repo) => change({ repo, pr: undefined })}
					/>
					<FilterSelect
						label="PR"
						value={filter.pr}
						options={prs}
						onChange={(pr) => change({ pr })}
					/>
					<DateField
						label="De"
						value={filter.from}
						onChange={(from) => change({ from })}
					/>
					<DateField
						label="Até"
						value={filter.to}
						onChange={(to) => change({ to })}
					/>
					<FilterSelect
						label="Versão"
						value={filter.version}
						options={plain(stats?.facets.versions ?? [])}
						onChange={(version) => change({ version })}
					/>
					<FilterSelect
						label="Modelo"
						value={filter.model}
						options={plain(stats?.facets.models ?? [])}
						onChange={(model) => change({ model })}
					/>
					{filtered && (
						<button type="button" class="btn" onClick={() => setFilter({})}>
							Limpar filtros
						</button>
					)}
				</div>
				{error && <p class="error">{error}</p>}
				{!stats && !error && <p class="empty">Carregando métricas…</p>}
				{stats && stats.overview.variantOnly > 0 && (
					<p class="st-note">
						{stats.overview.variantOnly} PR(s) só têm execuções de variante: a
						mais recente responde por elas.
					</p>
				)}
				{stats && stats.overview.reconstructed > 0 && (
					<p class="st-note">
						{stats.overview.reconstructed} PR(s) foram reconstruídas do banco.
						O que não foi gravado na época aparece como “sem dado”.
					</p>
				)}
				{stats && view === "overview" && (
					<Overview stats={stats} onDrill={setDrill} />
				)}
				{stats && view === "evolution" && (
					<Evolution stats={stats} onDrill={setDrill} />
				)}
				{stats && view === "cross" && (
					<Cross filter={filter} onDrill={setDrill} />
				)}
				{stats && view === "variants" && <Variants stats={stats} />}
			</div>
			{drill && <DrillPanel drill={drill} filter={filter} onClose={closeDrill} />}
		</main>
	);
}
