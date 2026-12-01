import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { detectDelimiter, parseDelimitedText, type Delimiter } from './delimitedText'
import './DelimitedPreview.css'

const DELIMITER_LABELS = {
  ',': 'comma',
  ';': 'semicolon',
  '\t': 'tab',
  '|': 'pipe',
} as const

const DELIMITERS: Delimiter[] = [',', ';', '\t', '|']

interface DelimitedPreviewProps {
  content: string
  preferredDelimiter: Delimiter
}

export default function DelimitedPreview({ content, preferredDelimiter }: DelimitedPreviewProps) {
  const { t, i18n } = useTranslation(undefined, { keyPrefix: 'files.csvPreview' })
  const [separator, setSeparator] = useState<Delimiter | 'auto'>('auto')
  const [hasHeader, setHasHeader] = useState(true)
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const tableRef = useRef<HTMLDivElement>(null)

  const detectedDelimiter = useMemo(() => detectDelimiter(content, preferredDelimiter), [content, preferredDelimiter])
  const delimiter = separator === 'auto' ? detectedDelimiter : separator
  const { rows, columnCount, malformedRow, truncated } = useMemo(
    () => parseDelimitedText(content, delimiter),
    [content, delimiter],
  )
  const numberFormat = useMemo(() => new Intl.NumberFormat(i18n.resolvedLanguage), [i18n.resolvedLanguage])
  const columns = useMemo(() => Array.from({ length: columnCount }, (_, index) => index), [columnCount])
  const dataStart = hasHeader && rows.length > 0 ? 1 : 0
  const query = filter.toLowerCase()
  const recordIndexes = useMemo(() => {
    const matches: number[] = []
    for (let index = dataStart; index < rows.length; index += 1) {
      if (!query || rows[index].some(cell => cell.toLowerCase().includes(query))) {
        matches.push(index)
      }
    }
    return matches
  }, [dataStart, query, rows])

  const pageSize = Math.min(50, Math.max(1, Math.floor(1500 / (columnCount + 1))))
  const pageCount = Math.max(1, Math.ceil(recordIndexes.length / pageSize))
  const currentPage = Math.min(page, pageCount - 1)
  const dataCount = rows.length - dataStart
  const pageIndexes = recordIndexes.slice(currentPage * pageSize, (currentPage + 1) * pageSize)

  useEffect(() => {
    if (tableRef.current) tableRef.current.scrollTop = 0
  }, [content, currentPage, delimiter, hasHeader, query])

  return (
    <div className="csv-preview">
      <div className="csv-preview-toolbar">
        <input
          className="csv-preview-filter"
          type="search"
          placeholder={t('filter')}
          aria-label={t('filter')}
          value={filter}
          onChange={event => {
            setFilter(event.target.value)
            setPage(0)
          }}
        />
        <label className="csv-preview-option">
          {t('separator')}
          <select
            value={separator}
            onChange={event => {
              setSeparator(event.target.value as Delimiter | 'auto')
              setPage(0)
            }}
          >
            <option value="auto">{t('automatic', { delimiter: t(DELIMITER_LABELS[detectedDelimiter]) })}</option>
            {DELIMITERS.map(value => (
              <option key={value} value={value}>{t(DELIMITER_LABELS[value])}</option>
            ))}
          </select>
        </label>
        <label className="csv-preview-option">
          <input
            type="checkbox"
            checked={hasHeader}
            onChange={event => {
              setHasHeader(event.target.checked)
              setPage(0)
            }}
          />
          {t('firstRowHeader')}
        </label>
      </div>

      {(truncated || malformedRow !== null) && (
        <div className="csv-preview-notices" role="status">
          {malformedRow !== null && <p>{t('malformed', { row: numberFormat.format(malformedRow) })}</p>}
          {truncated && <p>{t('truncated')}</p>}
        </div>
      )}

      <div className="csv-preview-scroll" ref={tableRef} tabIndex={0} role="region" aria-label={t('tableLabel')}>
        {columnCount > 0 && (
          <table className="csv-preview-table">
            <thead>
              <tr>
                <th className="csv-preview-row-number" scope="col" aria-label={t('rowNumber')}>#</th>
                {columns.map(column => {
                  const header = hasHeader ? rows[0]?.[column] : undefined
                  const label = header || t('column', { number: numberFormat.format(column + 1) })
                  return <th key={column} scope="col"><span title={label}>{label}</span></th>
                })}
              </tr>
            </thead>
            <tbody>
              {pageIndexes.map(recordIndex => (
                <tr key={recordIndex}>
                  <th className="csv-preview-row-number" scope="row">{numberFormat.format(recordIndex + 1)}</th>
                  {columns.map(column => {
                    const cell = rows[recordIndex][column]
                    return <td key={column}><span title={cell}>{cell}</span></td>
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {pageIndexes.length === 0 && (
          <p className="csv-preview-empty">{t(rows.length === 0 ? 'empty' : dataCount === 0 ? 'noDataRows' : 'noMatches')}</p>
        )}
      </div>

      <div className="csv-preview-footer">
        <span role="status">
          {t('size', { rows: numberFormat.format(dataCount), columns: numberFormat.format(columnCount) })}
          {query && ` · ${t('matches', { rows: numberFormat.format(recordIndexes.length) })}`}
        </span>
        {pageCount > 1 && (
          <div className="csv-preview-pagination">
            <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
              {t('previous')}
            </button>
            <span role="status">
              {t('page', { page: numberFormat.format(currentPage + 1), pages: numberFormat.format(pageCount) })}
            </span>
            <button type="button" disabled={currentPage === pageCount - 1} onClick={() => setPage(currentPage + 1)}>
              {t('next')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
