import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
]

const WIDTH = 264
const HEIGHT = 284

/** Date construction that keeps years < 100 literal (Date maps them to 1900+). */
function makeDate(year: number, month: number, day: number): Date {
  const d = new Date(2000, month, day)
  d.setFullYear(year)
  return d
}

function toIso(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/**
 * Calendar popup in the Obsidian style: month arrows, a month dropdown and a
 * directly typeable year field (changing years is one click), a day grid and
 * a Today shortcut. Picking a day calls onPick with a `YYYY-MM-DD` string.
 */
export function DatePicker({
  value,
  rect,
  onPick,
  onClose
}: {
  value: string
  rect: DOMRect
  onPick: (iso: string) => void
  onClose: () => void
}): React.JSX.Element {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  const today = new Date()
  const [viewYear, setViewYear] = useState(parts !== null ? Number(parts[1]) : today.getFullYear())
  const [viewMonth, setViewMonth] = useState(
    parts !== null ? Number(parts[2]) - 1 : today.getMonth()
  )

  // Escape closes without picking.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const first = makeDate(viewYear, viewMonth, 1)
  const start = makeDate(viewYear, viewMonth, 1 - first.getDay())
  const cells: Date[] = []
  for (let i = 0; i < 42; i++) {
    cells.push(makeDate(start.getFullYear(), start.getMonth(), start.getDate() + i))
  }
  const todayIso = toIso(today)

  const left = Math.max(8, Math.min(rect.left, window.innerWidth - WIDTH - 8))
  const top =
    rect.bottom + HEIGHT + 6 > window.innerHeight
      ? Math.max(8, rect.top - HEIGHT - 6)
      : rect.bottom + 6

  return (
    <>
      <div className="md-date-backdrop" onMouseDown={onClose} />
      <div className="md-date-picker" style={{ left, top }}>
        <div className="md-date-header">
          <button
            type="button"
            className="md-date-nav"
            title="Previous month"
            aria-label="Previous month"
            onClick={() => {
              setViewMonth(viewMonth === 0 ? 11 : viewMonth - 1)
              if (viewMonth === 0) setViewYear(viewYear - 1)
            }}
          >
            <ChevronLeft className="md-date-nav-icon" />
          </button>
          <select
            className="md-date-month"
            value={viewMonth}
            aria-label="Month"
            onChange={(e) => {
              setViewMonth(Number(e.target.value))
            }}
          >
            {MONTHS.map((m, i) => (
              <option key={m} value={i}>
                {m}
              </option>
            ))}
          </select>
          <input
            type="number"
            className="md-date-year"
            value={viewYear}
            aria-label="Year"
            onChange={(e) => {
              const y = Number(e.target.value)
              if (!Number.isNaN(y) && y >= 1 && y <= 9999) setViewYear(y)
            }}
          />
          <button
            type="button"
            className="md-date-nav"
            title="Next month"
            aria-label="Next month"
            onClick={() => {
              setViewMonth(viewMonth === 11 ? 0 : viewMonth + 1)
              if (viewMonth === 11) setViewYear(viewYear + 1)
            }}
          >
            <ChevronRight className="md-date-nav-icon" />
          </button>
        </div>
        <div className="md-date-grid">
          {WEEKDAYS.map((w) => (
            <span key={w} className="md-date-weekday">
              {w}
            </span>
          ))}
          {cells.map((d) => {
            const iso = toIso(d)
            const cls = [
              'md-date-cell',
              d.getMonth() !== viewMonth ? 'md-date-cell-outside' : '',
              iso === todayIso ? 'md-date-cell-today' : '',
              iso === value.trim() ? 'md-date-cell-selected' : ''
            ]
              .filter((c) => c !== '')
              .join(' ')
            return (
              <button
                key={iso}
                type="button"
                className={cls}
                onClick={() => {
                  onPick(iso)
                }}
              >
                {d.getDate()}
              </button>
            )
          })}
        </div>
        <div className="md-date-footer">
          <button
            type="button"
            className="md-date-today"
            onClick={() => {
              onPick(todayIso)
            }}
          >
            Today
          </button>
        </div>
      </div>
    </>
  )
}
