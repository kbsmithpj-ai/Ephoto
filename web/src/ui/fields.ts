import type { StoreApi, UseBoundStore } from 'zustand'
import { useShallow } from 'zustand/shallow'

/** a hook that reads several fields of a store at once and draws again only when one of them changes */
export const fieldsOf = <S extends object>(useStore: UseBoundStore<StoreApi<S>>) => <K extends keyof S>(...keys: K[]) =>
  useStore(useShallow((s) => Object.fromEntries(keys.map((k) => [k, s[k]])) as Pick<S, K>))
