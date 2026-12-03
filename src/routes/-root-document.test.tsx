import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const routerMocks = vi.hoisted(() => ({
	locale: "ja" as string | undefined,
	options: null as {
		head?: () => { meta?: Array<Record<string, string>> };
		shellComponent?: (props: { children: ReactNode }) => ReactNode;
	} | null,
}));

vi.mock("@tanstack/react-router", () => ({
	createRootRoute: (options: {
		head?: () => { meta?: Array<Record<string, string>> };
		shellComponent?: (props: { children: ReactNode }) => ReactNode;
	}) => {
		routerMocks.options = options;
		return { options };
	},
	HeadContent: () => <meta content="head-content" name="test-head" />,
	Outlet: () => <div />,
	redirect: (options: unknown) => options,
	Scripts: () => null,
	useRouterState: ({
		select,
	}: {
		select: (state: {
			matches: Array<{ routeId: string; params: { locale?: string } }>;
		}) => string;
	}) =>
		select({
			matches:
				routerMocks.locale === undefined
					? []
					: [{ routeId: "/$locale", params: { locale: routerMocks.locale } }],
		}),
}));

import "./__root";

describe("TanStack StartのルートHTMLドキュメント", () => {
	it("ブラウザーの自動翻訳を抑止するmetaタグをheadに含める", () => {
		const head = routerMocks.options?.head?.();

		expect(head?.meta).toContainEqual({
			name: "google",
			content: "notranslate",
		});
	});

	it("html要素にtranslate=noとロケール・書字方向を設定する", () => {
		const ShellComponent = routerMocks.options?.shellComponent;
		expect(ShellComponent).toBeDefined();
		if (!ShellComponent) return;

		routerMocks.locale = "ja";
		const jaHtml = renderToStaticMarkup(<ShellComponent>本文</ShellComponent>);
		expect(jaHtml).toMatch(
			/<html[^>]*\blang="ja"[^>]*\btranslate="no"|<html[^>]*\btranslate="no"[^>]*\blang="ja"/,
		);
		expect(jaHtml).toContain('dir="ltr"');

		routerMocks.locale = "ar";
		const arHtml = renderToStaticMarkup(<ShellComponent>本文</ShellComponent>);
		expect(arHtml).toContain('lang="ar"');
		expect(arHtml).toContain('dir="rtl"');
		expect(arHtml).toContain('translate="no"');
	});
});
