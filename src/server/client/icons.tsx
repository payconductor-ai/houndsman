/**
 * Ícones SVG inline (traço = `currentColor`) — sem dependência e sem requisição
 * externa; o cliente é servido localmente a partir de um bundle em memória.
 */

import type { ComponentChildren } from "preact";

export type IconProps = { size?: number; class?: string };

function Svg({
	size = 16,
	class: cls,
	children,
}: IconProps & { children: ComponentChildren }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.8"
			stroke-linecap="round"
			stroke-linejoin="round"
			class={cls}
			aria-hidden="true"
		>
			{children}
		</svg>
	);
}

export const ChevronRight = (p: IconProps) => (
	<Svg {...p}>
		<path d="m9 18 6-6-6-6" />
	</Svg>
);

export const CodeIcon = (p: IconProps) => (
	<Svg {...p}>
		<path d="m16 18 6-6-6-6" />
		<path d="m8 6-6 6 6 6" />
	</Svg>
);

export const ExternalLink = (p: IconProps) => (
	<Svg {...p}>
		<path d="M15 3h6v6" />
		<path d="M10 14 21 3" />
		<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
	</Svg>
);

/** Marca do GitHub (contorno) — usada em achados já publicados na PR. */
export const GitHub = (p: IconProps) => (
	<Svg {...p}>
		<path d="M9 19c-4.3 1.3-4.3-2.2-6-2.7" />
		<path d="M15 22v-3.9a3.4 3.4 0 0 0-.9-2.6c3-.3 6.1-1.5 6.1-6.8a5.3 5.3 0 0 0-1.4-3.7 4.9 4.9 0 0 0-.1-3.6s-1.1-.4-3.7 1.4a12.7 12.7 0 0 0-6.8 0C5.6 1 4.5 1.4 4.5 1.4a4.9 4.9 0 0 0-.1 3.6A5.3 5.3 0 0 0 3 8.7c0 5.2 3.1 6.4 6.1 6.8a3.4 3.4 0 0 0-.9 2.6V22" />
	</Svg>
);

export const Sparkles = (p: IconProps) => (
	<Svg {...p}>
		<path d="M11 3.5l1.7 4.3 4.3 1.7-4.3 1.7L11 15.5 9.3 11.2 5 9.5l4.3-1.7z" />
		<path d="M18.5 14.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
	</Svg>
);

export const Refresh = (p: IconProps) => (
	<Svg {...p}>
		<path d="M3.2 12a8.8 8.8 0 0 1 15-6.2L21 8" />
		<path d="M21 3.5V8h-4.5" />
		<path d="M20.8 12a8.8 8.8 0 0 1-15 6.2L3 16" />
		<path d="M3 20.5V16h4.5" />
	</Svg>
);

export const Clock = (p: IconProps) => (
	<Svg {...p}>
		<circle cx="12" cy="12" r="9" />
		<path d="M12 7.5V12l3 1.8" />
	</Svg>
);

export const Check = (p: IconProps) => (
	<Svg {...p}>
		<path d="m20 6.5-11 11-5-5" />
	</Svg>
);

/** Arco (não círculo fechado) — usado com `animation: spin` no fundo. */
export const Spinner = (p: IconProps) => (
	<Svg {...p}>
		<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5" />
	</Svg>
);

export const Search = (p: IconProps) => (
	<Svg {...p}>
		<circle cx="11" cy="11" r="7" />
		<path d="m20 20-3.6-3.6" />
	</Svg>
);

export const BranchIcon = (p: IconProps) => (
	<Svg {...p}>
		<circle cx="6" cy="5" r="2.4" />
		<circle cx="6" cy="19" r="2.4" />
		<circle cx="18" cy="8" r="2.4" />
		<path d="M6 7.4v9.2" />
		<path d="M18 10.4c0 3.8-4 3.4-6.5 5.4" />
	</Svg>
);

export const Alert = (p: IconProps) => (
	<Svg {...p}>
		<circle cx="12" cy="12" r="9" />
		<path d="M12 7.5V13" />
		<path d="M12 16.5h.01" />
	</Svg>
);

/** Lixeira — excluir a run. */
export const Trash = (p: IconProps) => (
	<Svg {...p}>
		<path d="M4 7h16" />
		<path d="M9 7V4h6v3" />
		<path d="m6.5 7 1 13h9l1-13" />
		<path d="M10 11v6M14 11v6" />
	</Svg>
);

export const ListIcon = (p: IconProps) => (
	<Svg {...p}>
		<path d="M9 6h12M9 12h12M9 18h12" />
		<path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
	</Svg>
);

export const Layers = (p: IconProps) => (
	<Svg {...p}>
		<path d="m12 3 9 5-9 5-9-5z" />
		<path d="m3 13 9 5 9-5" />
	</Svg>
);

/** Documento com linhas — aba de resumo. */
export const FileText = (p: IconProps) => (
	<Svg {...p}>
		<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
		<path d="M14 3v5h5" />
		<path d="M9 13h6M9 17h4" />
	</Svg>
);

/** Olho — "quem auditou o trecho" (watchdogs envolvidos). */
export const Watch = (p: IconProps) => (
	<Svg {...p}>
		<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12z" />
		<circle cx="12" cy="12" r="2.6" />
	</Svg>
);

/** Avião de papel — "enviar revisão". */
export const Send = (p: IconProps) => (
	<Svg {...p}>
		<path d="M22 2 11 13" />
		<path d="M22 2 15 22l-4-9-9-4z" />
	</Svg>
);

/** Pull request — aba de PRs da sidebar. */
export const GitPullRequest = (p: IconProps) => (
	<Svg {...p}>
		<circle cx="6" cy="6" r="2.4" />
		<circle cx="6" cy="18" r="2.4" />
		<circle cx="18" cy="18" r="2.4" />
		<path d="M6 8.4v7.2" />
		<path d="M18 15.6V12a4 4 0 0 0-4-4h-2.5" />
		<path d="m13.5 5.5-2.5 2.5 2.5 2.5" />
	</Svg>
);

/** Balão de conversa — aba de comentários. */
export const MessageSquare = (p: IconProps) => (
	<Svg {...p}>
		<path d="M21 15a3 3 0 0 1-3 3H8l-5 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z" />
	</Svg>
);

export function BarChart(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M4 20h16" />
			<path d="M7 16v-5" />
			<path d="M12 16V5" />
			<path d="M17 16v-8" />
		</Svg>
	);
}
