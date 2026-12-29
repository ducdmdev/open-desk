import { expect } from 'vitest';
import { page } from 'vitest/browser';

export const testId = (id: string) => page.getByTestId(id);

export const panelText = () => testId('panel-text');

export const barText = () => document.querySelector('[data-bar-region]')?.textContent ?? '';

export async function barSays(text: string): Promise<void> {
  await expect.poll(barText).toContain(text);
}

export const barButton = (name: string) => page.getByRole('button', { name, exact: true });

export async function standsOn(name: string): Promise<void> {
  await expect.element(page.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
}

export const statusRegions = () => new Set<Element>(document.querySelectorAll('output'));

export const regionOf = (id: string) => testId(id).element().closest('output') ?? document.body;
