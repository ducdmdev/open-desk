import '@web/styles.css';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { applyAccent, applyTheme } from '@web/theme/theme.ts';
import { Button } from '@web/ui/button.tsx';
import { Checkbox } from '@web/ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@web/ui/dropdown-menu.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const option = (name: string) => page.getByRole('option', { name, exact: true });
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const checkbox = (name: string) => page.getByRole('checkbox', { name, exact: true });

async function press(keys: string): Promise<void> {
  await userEvent.keyboard(keys);
}

async function openFromKeyboard(name: string): Promise<void> {
  button(name).element().focus();
  await press('{Enter}');
}

function RemoveFile() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)}>
        Remove file
      </Button>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove this file?</DialogTitle>
              <DialogDescription>It cannot be restored.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive-solid">
                Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      <Button type="button">Behind the dialog</Button>
    </>
  );
}

function Letters({ disabled = false }: { disabled?: boolean }) {
  return (
    <>
      <Select defaultValue="bravo" disabled={disabled}>
        <SelectTrigger aria-label="Letter">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="alpha">Alpha</SelectItem>
          <SelectItem value="bravo">Bravo</SelectItem>
          <SelectItem value="charlie" disabled>
            Charlie
          </SelectItem>
          <SelectItem value="delta">Delta</SelectItem>
        </SelectContent>
      </Select>
      <Button type="button">After</Button>
    </>
  );
}

function MoveMenu({ picked, disabled = false }: { picked: string[]; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" disabled={disabled}>
          Move
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Move to</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => picked.push('Open')}>Open</DropdownMenuItem>
        <DropdownMenuItem disabled onSelect={() => picked.push('In review')}>
          In review
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => picked.push('Done')}>Done</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Choices() {
  const [checked, setChecked] = useState<boolean | 'indeterminate'>('indeterminate');
  return (
    <>
      <Checkbox aria-label="Notify me" checked={checked} onCheckedChange={setChecked} />
      <Checkbox aria-label="Locked" disabled />
      <Button type="button">Save</Button>
    </>
  );
}

describe('Dialog', () => {
  const dialog = () => page.getByRole('dialog', { name: 'Remove this file?' });

  test('takes focus, keeps Tab inside and wraps both ways', async () => {
    await render(<RemoveFile />);

    await openFromKeyboard('Remove file');

    await expect.element(dialog()).toHaveAccessibleDescription('It cannot be restored.');
    await expect.element(button('Cancel')).toHaveFocus();
    await userEvent.tab();
    await expect.element(button('Remove')).toHaveFocus();
    await userEvent.tab();
    await expect.element(button('Close')).toHaveFocus();
    await userEvent.tab();
    await expect.element(button('Cancel')).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(button('Close')).toHaveFocus();
  });

  test('closes on Escape and returns focus to the control that opened it', async () => {
    await render(<RemoveFile />);
    await openFromKeyboard('Remove file');
    await expect.element(button('Cancel')).toHaveFocus();

    await press('{Escape}');

    await expect.poll(() => dialog().query()).toBeNull();
    await expect.element(button('Remove file')).toHaveFocus();
  });

  test('returns focus after its own Close and Cancel buttons too', async () => {
    await render(<RemoveFile />);

    for (const name of ['Close', 'Cancel']) {
      await openFromKeyboard('Remove file');
      await expect.element(button('Cancel')).toHaveFocus();
      button(name).element().focus();
      await press('{Enter}');

      await expect.poll(() => dialog().query()).toBeNull();
      await expect.element(button('Remove file')).toHaveFocus();
    }
  });
});

describe('Select', () => {
  const letter = () => page.getByRole('combobox', { name: 'Letter' });
  const list = () => page.getByRole('listbox');

  test('opens on the chosen option, moves past a disabled one without wrapping and chooses with Enter', async () => {
    await render(<Letters />);
    letter().element().focus();

    await press('{Enter}');

    await expect.element(option('Bravo')).toHaveFocus();
    await expect.element(option('Bravo')).toHaveAttribute('aria-selected', 'true');
    await expect.element(option('Charlie')).toHaveAttribute('aria-disabled', 'true');
    await press('{ArrowDown}');
    await expect.element(option('Delta')).toHaveFocus();
    await press('{ArrowDown}');
    await expect.element(option('Delta')).toHaveFocus();
    await press('{Home}');
    await expect.element(option('Alpha')).toHaveFocus();
    await press('{End}');
    await expect.element(option('Delta')).toHaveFocus();
    await press('{Enter}');

    await expect.poll(() => list().query()).toBeNull();
    await expect.element(letter()).toHaveFocus();
    await expect.element(letter()).toHaveTextContent('Delta');
  });

  test('opens with Space and ArrowDown, and Escape gives the focus back with the value unchanged', async () => {
    await render(<Letters />);
    letter().element().focus();

    for (const key of [' ', '{ArrowDown}']) {
      await press(key);
      await expect.element(option('Bravo')).toHaveFocus();
      await press('{ArrowUp}');
      await expect.element(option('Alpha')).toHaveFocus();
      await press('{Escape}');

      await expect.poll(() => list().query()).toBeNull();
      await expect.element(letter()).toHaveFocus();
      await expect.element(letter()).toHaveTextContent('Bravo');
      await expect.element(letter()).toHaveAttribute('aria-expanded', 'false');
    }
  });

  test('is skipped by Tab when disabled', async () => {
    await render(<Letters disabled />);

    await userEvent.tab();

    await expect.element(letter()).toBeDisabled();
    await expect.element(button('After')).toHaveFocus();
  });
});

describe('DropdownMenu', () => {
  const menu = () => page.getByRole('menu');

  test('opens on the first item and moves with the arrows past a disabled item, without wrapping', async () => {
    await render(<MoveMenu picked={[]} />);

    await openFromKeyboard('Move');

    await expect.element(item('Open')).toHaveFocus();
    await expect.element(item('In review')).toHaveAttribute('aria-disabled', 'true');
    await press('{ArrowUp}');
    await expect.element(item('Open')).toHaveFocus();
    await press('{ArrowDown}');
    await expect.element(item('Done')).toHaveFocus();
    await press('{ArrowDown}');
    await expect.element(item('Done')).toHaveFocus();
    await press('{Home}');
    await expect.element(item('Open')).toHaveFocus();
    await press('{End}');
    await expect.element(item('Done')).toHaveFocus();
  });

  test('runs the chosen item with Enter and returns focus to its trigger', async () => {
    const picked: string[] = [];
    await render(<MoveMenu picked={picked} />);
    await openFromKeyboard('Move');
    await expect.element(item('Open')).toHaveFocus();

    await press('{ArrowDown}');
    await expect.element(item('Done')).toHaveFocus();
    await press('{Enter}');

    await expect.poll(() => menu().query()).toBeNull();
    await expect.element(button('Move')).toHaveFocus();
    expect(picked).toEqual(['Done']);
  });

  test('closes on Escape without running anything and returns focus to its trigger', async () => {
    const picked: string[] = [];
    await render(<MoveMenu picked={picked} />);
    await openFromKeyboard('Move');
    await expect.element(item('Open')).toHaveFocus();
    await expect.element(menu()).toBeVisible();

    await press('{Escape}');

    await expect.poll(() => menu().query()).toBeNull();
    await expect.element(button('Move')).toHaveFocus();
    await expect.element(button('Move')).toHaveAttribute('aria-expanded', 'false');
    expect(picked).toEqual([]);
  });

  test('does not open from a disabled trigger', async () => {
    await render(<MoveMenu picked={[]} disabled />);

    await openFromKeyboard('Move');

    await expect.element(button('Move')).toBeDisabled();
    expect(menu().query()).toBeNull();
  });
});

describe('Checkbox', () => {
  test('is reached with Tab and toggled with Space, not with Enter', async () => {
    await render(<Choices />);

    await userEvent.tab();

    await expect.element(checkbox('Notify me')).toHaveFocus();
    await expect.element(checkbox('Notify me')).toHaveAttribute('aria-checked', 'mixed');
    await press(' ');
    await expect.element(checkbox('Notify me')).toHaveAttribute('aria-checked', 'true');
    await press(' ');
    await expect.element(checkbox('Notify me')).toHaveAttribute('aria-checked', 'false');
    await press('{Enter}');
    await expect.element(checkbox('Notify me')).toHaveAttribute('aria-checked', 'false');
    await expect.element(checkbox('Notify me')).toHaveFocus();
  });

  test('is skipped by Tab when disabled', async () => {
    await render(<Choices />);
    checkbox('Notify me').element().focus();

    await userEvent.tab();

    await expect.element(checkbox('Locked')).toBeDisabled();
    await expect.element(button('Save')).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(checkbox('Notify me')).toHaveFocus();
  });
});

function luminance(color: string): number {
  const context = document.createElement('canvas').getContext('2d');
  if (context === null) throw new Error('no canvas');
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(left: string, right: string): number {
  const [dark = 0, light = 0] = [luminance(left), luminance(right)].sort((first, second) => first - second);
  return (light + 0.05) / (dark + 0.05);
}

describe('a destructive action beside the main one', () => {
  test.each(['light', 'dark'] as const)('differs without colour with a red accent in %s', async (mode) => {
    applyAccent('#ff0000');
    applyTheme(mode);
    try {
      await render(
        <>
          <Button type="button">Save</Button>
          <Button type="button" variant="destructive">
            Delete
          </Button>
        </>,
      );
      const main = getComputedStyle(button('Save').element());
      const destructive = getComputedStyle(button('Delete').element());

      expect(contrast(main.backgroundColor, destructive.backgroundColor)).toBeGreaterThan(3);
      expect(destructive.borderTopColor).not.toBe(destructive.backgroundColor);
    } finally {
      applyAccent(DEFAULT_ACCENT);
      applyTheme('system');
    }
  });
});
