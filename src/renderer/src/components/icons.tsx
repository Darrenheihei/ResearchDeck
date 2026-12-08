export {
  BookText as BookTextIcon,
  ChevronDown as ChevronDownIcon,
  ChevronLeft as ChevronLeftIcon,
  ChevronRight as ChevronRightIcon,
  ChevronUp as ChevronUpIcon,
  CircleAlert as CircleAlertIcon,
  CircleCheck as CircleCheckIcon,
  File as FileIcon,
  FileSignature as FileSignatureIcon,
  Folder as FolderIcon,
  FolderClosed as FolderClosedIcon,
  FolderOpen as FolderOpenIcon,
  Info as InfoIcon,
  LibraryBig as LibraryBigIcon,
  Minus as MinusIcon,
  Moon as MoonIcon,
  Maximize as MaximizeIcon,
  Minimize as MinimizeIcon,
  Palette as PaletteIcon,
  Pause as PauseIcon,
  Pencil as PencilIcon,
  Play as PlayIcon,
  Plus as PlusIcon,
  RefreshCw as RefreshIcon,
  Search as SearchIcon,
  Settings as SettingsIcon,
  Sun as SunIcon,
  Subscript as SubscriptIcon,
  Superscript as SuperscriptIcon,
  Link as LinkIcon,
  TriangleAlert as TriangleAlertIcon,
  Trash2 as TrashIcon,
  Volume2 as VolumeIcon,
  VolumeX as VolumeOffIcon,
  X as XIcon
} from 'lucide-react'

interface IconProps {
  className?: string
}

/** Document with folded corner and "PDF" — for PDF files. */
export function PdfIcon({ className = 'h-4 w-4' }: IconProps): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M14 2v4a2 2 0 0 0 2 2h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="12"
        y="16.5"
        textAnchor="middle"
        fontSize="6.5"
        fontWeight="700"
        fill="currentColor"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        PDF
      </text>
    </svg>
  )
}

/** Document with folded corner and "MD" — for Markdown files. */
export function MarkdownIcon({ className = 'h-4 w-4' }: IconProps): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M14 2v4a2 2 0 0 0 2 2h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="12"
        y="16.5"
        textAnchor="middle"
        fontSize="6.5"
        fontWeight="700"
        fill="currentColor"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        MD
      </text>
    </svg>
  )
}

interface FileTypeIconProps extends IconProps {
  /** The file's format, written across the icon ("PNG", "MOV"). */
  label: string
}

/** The label's type size: a four-letter format ("JPEG", "WEBM") is set smaller
 * to fit the frame. */
function labelSize(label: string): number {
  return label.length >= 4 ? 5 : 6.5
}

/** A photo — a framed landscape under the sun — labelled with its format
 * ("PNG", "JPEG", …): for image files. */
export function ImageIcon({ className = 'h-4 w-4', label }: FileTypeIconProps): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <rect
        x="3"
        y="4"
        width="18"
        height="16"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
      <circle cx="17" cy="7.5" r="1.2" fill="currentColor" />
      <path
        d="M3.5 20 8.5 15.5 12 18.5l3-3L20.5 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="12"
        y="14.3"
        textAnchor="middle"
        fontSize={labelSize(label)}
        fontWeight="700"
        fill="currentColor"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        {label}
      </text>
    </svg>
  )
}

/** A film strip, labelled with its format ("MP4", "MOV", …): for video files. */
export function VideoIcon({ className = 'h-4 w-4', label }: FileTypeIconProps): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <rect
        x="3"
        y="4"
        width="18"
        height="16"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
      {/* Sprocket holes along the top and bottom edges. */}
      <path
        d="M7 4v3M12 4v3M17 4v3M7 17v3M12 17v3M17 17v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <text
        x="12"
        y="14.3"
        textAnchor="middle"
        fontSize={labelSize(label)}
        fontWeight="700"
        fill="currentColor"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        {label}
      </text>
    </svg>
  )
}
