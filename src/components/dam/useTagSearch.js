import { useEffect, useState } from 'react'
import damService from '../../services/damService'

const DEBOUNCE_MS = 350

/** Yazılan metinle başlayan etiketler; metin 2 harften kısaysa hiç okuma yapılmaz. */
export default function useTagSearch(text) {
  const [results, setResults] = useState([])

  useEffect(() => {
    let stale = false
    setResults([])
    if (text.trim().length < 2) return
    const timer = setTimeout(() => {
      damService
        .searchTags(text)
        .then((tags) => !stale && setResults(tags))
        .catch((err) => console.error('Etiket araması başarısız:', err))
    }, DEBOUNCE_MS)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [text])

  return results
}
