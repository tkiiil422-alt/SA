import { useCallback, useState, type Dispatch, type SetStateAction } from 'react'

/**
 * In-memory only: prompts and staged attachments may be sensitive. An updater retains its
 * original scope after navigation, so an upload or failure can't put data into another chat.
 */
export function useWorkbenchDraftField<T>(scope: string, empty: T): [T, Dispatch<SetStateAction<T>>, (key: string) => void] {
  const [fields, setFields] = useState<ReadonlyMap<string, T>>(() => new Map())
  const remove = useCallback((key: string) => {
    setFields(previous => {
      if (!previous.has(key)) return previous
      const next = new Map(previous)
      next.delete(key)
      return next
    })
  }, [])
  const update = useCallback<Dispatch<SetStateAction<T>>>(action => {
    if (!scope) return
    setFields(previous => {
      const before = previous.get(scope) ?? empty
      const after = typeof action === 'function' ? (action as (value: T) => T)(before) : action
      if (Object.is(before, after)) return previous
      const next = new Map(previous)
      if (Object.is(after, empty)) next.delete(scope)
      else next.set(scope, after)
      return next
    })
  }, [scope, empty])
  return [fields.get(scope) ?? empty, update, remove]
}
