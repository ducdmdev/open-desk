export const BAR_REGION = 'data-bar-region';

export const BAR_BODY = 'data-bar-body';

export function onBar(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${BAR_REGION}], [${BAR_BODY}]`) !== null;
}
