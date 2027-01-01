import type { Page } from "playwright";
export function usable(page: Page, where: string, options?: { dark?: boolean; skip?: string[] }): Promise<void>;
export function usability(): { screens: number; problems: string[] };
