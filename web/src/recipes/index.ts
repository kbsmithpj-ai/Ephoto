import type { Recipe } from '../types/models'
/** STUB - implemented by the looks workstream; keep these exports. */
export const BUILTIN_RECIPES: Recipe[] = []
export interface RecipeProgress { done: number; total: number; current: string; errors: { id: string; message: string }[]; outputs: string[] }
export interface RecipeRun { promise: Promise<RecipeProgress>; cancel(): void; /** restore every photo's previous edit + metadata */ undo(): Promise<void> }
export function runRecipe(_r: Recipe, _ids: string[], _on: (p: RecipeProgress) => void): RecipeRun { throw new Error('not implemented') }
/** copy the given sections of one edit to many photos (Sync / paste to selection) */
export async function syncEdits(_ids: string[], _from: import('../types/edits').EditParams, _keys: import('../types/edits').SectionKey[]): Promise<{ undo(): Promise<void> }> { throw new Error('not implemented') }
/** plain-language one-line summary of a step, for the recipe editor */
export function describeStep(_s: import('../types/models').RecipeStep): string { return '' }
