import { useState } from "react"

export interface UseCopyToClipboardOptions {
  timeout?: number
  onCopy?: () => void
}

export interface UseCopyToClipboardResult {
  isCopied: boolean
  copyToClipboard: (value: string) => void
}

export function useCopyToClipboard({
  timeout = 2000,
  onCopy
}: UseCopyToClipboardOptions = {}): UseCopyToClipboardResult {
  const [isCopied, setIsCopied] = useState<boolean>(false)

  const copyToClipboard = (value: string): void => {
    if (typeof window === "undefined" || !navigator.clipboard.writeText) {
      return
    }

    if (!value) return

    navigator.clipboard.writeText(value).then(() => {
      setIsCopied(true)

      if (onCopy) {
        onCopy()
      }

      if (timeout !== 0) {
        setTimeout(() => {
          setIsCopied(false)
        }, timeout)
      }
    }, console.error)
  }

  return { isCopied, copyToClipboard }
}