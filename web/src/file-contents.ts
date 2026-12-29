import { HEAD_BYTES, wrongContent } from '@web/attachments-model.ts';

export async function wrongContents(files: readonly File[]): Promise<ReadonlyMap<File, string>> {
  const read = await Promise.all(
    files.map(async (file) => {
      const why = await file
        .slice(0, HEAD_BYTES)
        .arrayBuffer()
        .then(
          (head) => wrongContent(file, new Uint8Array(head)),
          () => null,
        );
      return why === null ? [] : [[file, why] as const];
    }),
  );
  return new Map(read.flat());
}
