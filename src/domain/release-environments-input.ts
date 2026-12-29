import { oneSpaced } from '@desk/utilities/spaces.ts';
import { z } from 'zod';

export const MAX_ENVIRONMENTS_PER_PROJECT = 20;

export const environmentKeyInput = z.string().nonempty().max(64);
export const environmentNameInput = z.string().overwrite(oneSpaced).nonempty().max(64);
export const versionUrlInput = z.string().max(2048);
export const versionFieldInput = z.string().trim().nonempty().max(64);
export const environmentRepoInput = z.string().max(201);
