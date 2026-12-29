import type { MarkdownRendererOptions } from '@a2ui/markdown-it';
import { A2uiSurface, createComponentImplementation, MarkdownContext } from '@a2ui/react';
import { createFunctionImplementation, MessageProcessor } from '@a2ui/web_core';
import { AudioPlayerApi, basicCatalog, ImageApi, OpenUrlApi, VideoApi } from '@a2ui/web_core/catalogs/basic/v1';
import { mediaHost } from '@web/attachments-model.ts';
import { renderSafeMarkdown } from '@web/markdown-preview.ts';
import { count } from '@web/say.ts';
import { useEffect, useState } from 'react';

function isDataImage(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith('data:image/');
}

function MediaPlaceholder({ kind, url }: { kind: string; url: unknown }) {
  return (
    <div
      className="rounded-control border border-dashed border-line bg-surface-sunken p-3 text-xs text-ink-quiet"
      data-testid="a2ui-media-placeholder"
    >
      {kind} {mediaHost(url)} is not loaded in the desk preview.
    </div>
  );
}

const PreviewImage = createComponentImplementation(ImageApi, ({ props }) =>
  isDataImage(props.url) ? (
    <img src={props.url} alt="" className="max-w-full" />
  ) : (
    <MediaPlaceholder kind="Image" url={props.url} />
  ),
);

const PreviewVideo = createComponentImplementation(VideoApi, ({ props }) => (
  <MediaPlaceholder kind="Video" url={props.url} />
));

const PreviewAudio = createComponentImplementation(AudioPlayerApi, ({ props }) => (
  <MediaPlaceholder kind="Audio" url={props.url} />
));

const REPLACEMENTS = new Map([
  [ImageApi.name, PreviewImage],
  [VideoApi.name, PreviewVideo],
  [AudioPlayerApi.name, PreviewAudio],
]);

const previewComponents = [...basicCatalog.components.values()].map(
  (component) => REPLACEMENTS.get(component.name) ?? component,
);

function previewCatalog(onAction: (name: string) => void) {
  const openUrl = createFunctionImplementation(OpenUrlApi, () => {
    onAction(`${OpenUrlApi.name} (not opened)`);
  });
  return basicCatalog.copyWith({
    components: previewComponents,
    functions: [...basicCatalog.functions.values()].map((entry) => (entry.name === OpenUrlApi.name ? openUrl : entry)),
  });
}

function renderPreviewMarkdown(value: string, options?: MarkdownRendererOptions): Promise<string> {
  return renderSafeMarkdown(value, options, 'drop');
}

function createPreview(messages: unknown, onAction: (name: string) => void) {
  const processor = new MessageProcessor([previewCatalog(onAction)], (action) => onAction(action.name));
  const errors = processor
    .processMessagesWithErrors(messages)
    .map(({ error }) =>
      [error.code, error.path, error.message].filter((part) => part !== undefined && part !== '').join(' · '),
    );
  return { processor, errors };
}

export default function A2uiPreview({ messages }: { messages: unknown }) {
  const [lastAction, setLastAction] = useState<string | null>(null);
  const [preview] = useState(() => createPreview(messages, setLastAction));
  const [surfaces, setSurfaces] = useState(() => [...preview.processor.model.surfacesMap.values()]);

  useEffect(() => {
    const sync = () => setSurfaces([...preview.processor.model.surfacesMap.values()]);
    const created = preview.processor.onSurfaceCreated(sync);
    const deleted = preview.processor.onSurfaceDeleted(sync);
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [preview]);

  return (
    <MarkdownContext.Provider value={renderPreviewMarkdown}>
      <div className="desk-a2ui flex flex-col gap-3" data-testid="attachment-preview-a2ui">
        <p className="text-xs text-ink-quiet" data-testid="a2ui-preview-note">
          A read-only A2UI prototype. Nothing is sent anywhere. Links stay closed. Outside media does not load.
          {lastAction === null ? null : ` Last action: ${lastAction}.`}
        </p>
        {preview.errors.length > 0 ? (
          <details className="text-sm text-danger-ink" role="alert" data-testid="a2ui-preview-errors">
            <summary>The renderer found {count(preview.errors.length, 'problem')}. Parts may be missing.</summary>
            <ul className="mt-2 list-disc pl-5 text-xs">
              {preview.errors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          </details>
        ) : null}
        {surfaces.length === 0 ? (
          <p className="text-sm text-ink-quiet" data-testid="a2ui-preview-empty">
            The prototype leaves no surface to show.
          </p>
        ) : (
          surfaces.map((surface) => (
            <div
              key={surface.id}
              className="rounded-surface border border-line bg-surface p-4"
              data-testid="a2ui-preview-surface"
            >
              <A2uiSurface surface={surface} />
            </div>
          ))
        )}
      </div>
    </MarkdownContext.Provider>
  );
}
