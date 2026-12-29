import { type MarkdownRendererOptions, renderMarkdown } from '@a2ui/markdown-it';
import { PREVIEW_FORBIDDEN_ATTRIBUTES, PREVIEW_FORBIDDEN_TAGS } from '@web/attachments-model.ts';
import DOMPurify from 'dompurify';

const SAFE_LINK = /^(?:https?|mailto):/iu;

type Purifier = ReturnType<typeof DOMPurify>;

let purifier: Purifier | null = null;

function preparedPurifier(): Purifier {
  if (purifier !== null) return purifier;
  const created = DOMPurify(window);
  created.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName !== 'A') return;
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  });
  purifier = created;
  return created;
}

export async function renderSafeMarkdown(
  value: string,
  options: MarkdownRendererOptions | undefined,
  links: 'keep' | 'drop',
): Promise<string> {
  const html = await renderMarkdown(value, options);
  return preparedPurifier().sanitize(html, {
    FORBID_TAGS: links === 'keep' ? PREVIEW_FORBIDDEN_TAGS : [...PREVIEW_FORBIDDEN_TAGS, 'a'],
    FORBID_ATTR: PREVIEW_FORBIDDEN_ATTRIBUTES,
    ALLOWED_URI_REGEXP: SAFE_LINK,
  });
}
