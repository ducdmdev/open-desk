import { BAR_REGION } from '@web/ui/bar-region.ts';

function measuredAs(property: string) {
  return (node: HTMLElement | null) => {
    if (node === null) return undefined;
    const root = document.documentElement;
    const watch = new ResizeObserver(() => root.style.setProperty(property, `${node.offsetHeight}px`));
    watch.observe(node);
    return () => {
      watch.disconnect();
      root.style.removeProperty(property);
    };
  };
}

export const measuredFoot = measuredAs('--foot-height');

const LIFTED = 'data-bar-over-dialog';
const CLEAR_PX = 8;

const dialogFeet: HTMLElement[] = [];

function standClearOfTheDialog(): void {
  const root = document.documentElement;
  const foot = dialogFeet.at(-1);
  const bars = document.querySelector<HTMLElement>(`[${BAR_REGION}]`);
  root.removeAttribute(LIFTED);
  if (foot === undefined || bars === null) {
    root.style.removeProperty('--dialog-foot');
    return;
  }
  const dialog = foot.closest('[role="dialog"], [role="alertdialog"]') ?? foot;
  const resting = Number.parseFloat(getComputedStyle(bars).bottom) || 0;
  if (window.innerHeight - resting - bars.offsetHeight - CLEAR_PX >= dialog.getBoundingClientRect().bottom) return;
  root.style.setProperty('--dialog-foot', `${Math.max(0, window.innerHeight - foot.getBoundingClientRect().top)}px`);
  root.setAttribute(LIFTED, '');
}

export function measuredDialogFoot(node: HTMLElement | null) {
  if (node === null) return undefined;
  dialogFeet.push(node);
  const dialog = node.closest('[role="dialog"], [role="alertdialog"]');
  const bars = document.querySelector<HTMLElement>(`[${BAR_REGION}]`);
  const watch = new ResizeObserver(standClearOfTheDialog);
  watch.observe(node);
  if (dialog !== null) watch.observe(dialog);
  if (bars !== null) watch.observe(bars);
  dialog?.addEventListener('animationend', standClearOfTheDialog);
  window.addEventListener('resize', standClearOfTheDialog);
  window.addEventListener('scroll', standClearOfTheDialog, { capture: true, passive: true });
  standClearOfTheDialog();
  return () => {
    dialogFeet.splice(dialogFeet.indexOf(node), 1);
    watch.disconnect();
    dialog?.removeEventListener('animationend', standClearOfTheDialog);
    window.removeEventListener('resize', standClearOfTheDialog);
    window.removeEventListener('scroll', standClearOfTheDialog, true);
    standClearOfTheDialog();
  };
}
