import {
  BasicTextStyleButton,
  CreateLinkButton,
  FormattingToolbar,
  FormattingToolbarController,
  useActiveStyles,
  useBlockNoteEditor,
  useComponentsContext,
  usePortalElement
} from '@blocknote/react'
import { Eraser, Sigma } from 'lucide-react'
import { SubscriptIcon, SuperscriptIcon } from '../../icons'
import { makeInlineEquation, selectionLatex } from './MathBlock'
import type { BodyEditor } from './CalloutBlock'

/**
 * The text-selection formatting toolbar, rebuilt from BlockNote's own toolbar
 * components with the complete set of inline formats the editor supports:
 * bold, italic, underline, strike, code, superscript, subscript, text color,
 * background color, link, inline equation, and clear formatting.
 *
 * Why not the default toolbar: it has no inline-code button, no clear-format
 * button, and hides the two color pickers inside a single combined dropdown.
 * BlockNote's default toolbar is disabled on the `BlockNoteView`
 * (`formattingToolbar={false}`) and this controller is rendered as a child.
 *
 * Block-level settings (text alignment, indent/outdent, block type) are
 * deliberately left out: alignment has no markdown representation, and the
 * others are already reachable through the keyboard and the `/` menu.
 */

/** BlockNote's default palette (the `default` entry resets the style). */
const COLORS = [
  'default',
  'gray',
  'brown',
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink'
] as const

/** The theme colors BlockNote applies per palette entry. */
const TEXT_COLORS: Record<string, string> = {
  gray: '#9b9a97',
  brown: '#64473a',
  red: '#e03e3e',
  orange: '#d9730d',
  yellow: '#dfab01',
  green: '#4d6461',
  blue: '#0b6e99',
  purple: '#6940a5',
  pink: '#ad1a72'
}

const BACKGROUND_COLORS: Record<string, string> = {
  gray: '#ebeced',
  brown: '#e9e5e3',
  red: '#fbe4e4',
  orange: '#f6e9d9',
  yellow: '#fbf3db',
  green: '#ddedea',
  blue: '#ddebf1',
  purple: '#eae4f2',
  pink: '#f4dfeb'
}

const LABELS: Record<string, string> = {
  default: 'Default',
  gray: 'Gray',
  brown: 'Brown',
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink'
}

/** A round swatch for a palette entry; "default" is a struck-through circle. */
function Swatch({
  kind,
  color
}: {
  kind: 'text' | 'background'
  color: string
}): React.JSX.Element {
  const palette = kind === 'text' ? TEXT_COLORS : BACKGROUND_COLORS
  const line = 'var(--bn-colors-hovered-text, #888)'
  return (
    <span
      style={{
        display: 'inline-block',
        position: 'relative',
        width: 16,
        height: 16,
        borderRadius: '50%',
        border: `1px solid ${line}`,
        background: color === 'default' ? 'transparent' : palette[color]
      }}
    >
      {color === 'default' && (
        <span
          style={{
            position: 'absolute',
            left: -1,
            top: 7,
            width: 16,
            height: 1,
            background: line,
            transform: 'rotate(-45deg)'
          }}
        />
      )}
    </span>
  )
}

/**
 * The toolbar icon for a color menu: a hollow "A" inside a rounded square, both
 * drawn as outlines only (surface color inside) in the specified color. The
 * text-color icon has a gray square and a black A; the background-color icon
 * inverts it (black square, gray A), so the icon shows which of the two — the
 * text or the area around it — takes the color. Black is the theme's ink and
 * the gray a mid-gray derived from it (ink blended into the surface:
 * `#98989c` in light mode, `#75757b` in dark), so the icons stay legible on
 * the dark toolbar too — darker than the `---` rule's `--line`, lighter than
 * `--ink-soft`; adjust the 45% to tune.
 * The letter is wide with a thin wall so its hollow interior reads at 20px.
 */
function ColorIcon({ kind }: { kind: 'text' | 'background' }): React.JSX.Element {
  const gray = 'color-mix(in srgb, var(--ink) 45%, var(--surface))'
  const square = kind === 'text' ? gray : 'var(--ink)'
  const letter = kind === 'text' ? 'var(--ink)' : gray
  return (
    <svg
      width={20}
      height={20}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block' }}
    >
      <rect
        x={2.75}
        y={2.75}
        width={18.5}
        height={18.5}
        rx={5}
        style={{ fill: 'var(--surface)', stroke: square, strokeWidth: 1.8 }}
      />
      <path
        d="M7.6 17.4 12 6.9l4.4 10.5M9.9 13.9h4.2"
        style={{
          stroke: letter,
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round'
        }}
      />
    </svg>
  )
}

/**
 * A color dropdown (text or background). Same structure as BlockNote's
 * `ColorStyleButton`, but as two dedicated buttons with the whole palette
 * laid out as menu items so each color is one click away.
 */
function ColorMenuButton({ kind }: { kind: 'text' | 'background' }): React.JSX.Element {
  const Components = useComponentsContext()!
  const editor = useBlockNoteEditor()!
  const portalElement = usePortalElement()
  const active = useActiveStyles(editor) as { textColor?: string; backgroundColor?: string }

  const current = (kind === 'text' ? active.textColor : active.backgroundColor) ?? 'default'
  const styleKey = kind === 'text' ? 'textColor' : 'backgroundColor'
  const tooltip = kind === 'text' ? 'Text color' : 'Background color'

  const setColor = (color: string): void => {
    if (color === 'default') {
      editor.removeStyles({ [styleKey]: color })
    } else {
      editor.addStyles({ [styleKey]: color })
    }
    editor.focus()
  }

  return (
    <Components.Generic.Menu.Root portalElement={portalElement}>
      <Components.Generic.Menu.Trigger>
        <Components.FormattingToolbar.Button
          className="bn-button"
          label={tooltip}
          mainTooltip={tooltip}
          icon={<ColorIcon kind={kind} />}
        />
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown className="bn-menu-dropdown bn-color-picker-dropdown">
        {COLORS.map((color) => (
          <Components.Generic.Menu.Item
            key={color}
            icon={<Swatch kind={kind} color={color} />}
            checked={current === color}
            onClick={() => setColor(color)}
          >
            {LABELS[color]}
          </Components.Generic.Menu.Item>
        ))}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>
  )
}

/** Removes every inline format from the selection (styles and colors). */
function ClearFormatButton(): React.JSX.Element {
  const Components = useComponentsContext()!
  const editor = useBlockNoteEditor()!
  const active = useActiveStyles(editor) as {
    bold?: boolean
    italic?: boolean
    underline?: boolean
    strike?: boolean
    code?: boolean
    superscript?: boolean
    subscript?: boolean
    textColor?: string
    backgroundColor?: string
  }
  const hasFormats =
    active.bold === true ||
    active.italic === true ||
    active.underline === true ||
    active.strike === true ||
    active.code === true ||
    active.superscript === true ||
    active.subscript === true ||
    active.textColor !== undefined ||
    active.backgroundColor !== undefined

  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Clear formatting"
      mainTooltip="Clear formatting"
      icon={<Eraser size={20} />}
      isDisabled={!hasFormats}
      onClick={() => {
        // The toolbar's editor is typed with BlockNote's default styles; the
        // script styles are the body schema's own (ScriptStyles.ts).
        editor.removeStyles({
          bold: true,
          italic: true,
          underline: true,
          strike: true,
          code: true,
          superscript: true,
          subscript: true,
          textColor: 'default',
          backgroundColor: 'default'
        } as never)
        editor.focus()
      }}
    />
  )
}

/**
 * Toggles the superscript or subscript style (custom styles; see
 * ScriptStyles.ts). BlockNote's `BasicTextStyleButton` only knows its built-in
 * styles, so this mirrors it for the two script styles.
 */
function ScriptStyleButton({ type }: { type: 'superscript' | 'subscript' }): React.JSX.Element {
  const Components = useComponentsContext()!
  const editor = useBlockNoteEditor()!
  const active = useActiveStyles(editor) as { superscript?: boolean; subscript?: boolean }
  const label = type === 'superscript' ? 'Superscript' : 'Subscript'
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label={label}
      mainTooltip={label}
      icon={type === 'superscript' ? <SuperscriptIcon size={20} /> : <SubscriptIcon size={20} />}
      isSelected={active[type] === true}
      onClick={() => {
        editor.toggleStyles({ [type]: true } as never)
        editor.focus()
      }}
    />
  )
}

/**
 * Turns the selected text into an inline equation (Notion's √x): the text
 * becomes the LaTeX of an inline equation replacing it; a bare caret gets an
 * empty one with its input open. Disabled when the selection spans blocks,
 * which a single inline node cannot replace. See MathBlock.tsx.
 */
function InlineEquationButton(): React.JSX.Element {
  const Components = useComponentsContext()!
  const editor = useBlockNoteEditor()!
  // The toolbar's editor is typed with BlockNote's default schema; the
  // inline equation is the body schema's own (MathBlock.tsx).
  const mathEditor = editor as unknown as BodyEditor
  const latex = selectionLatex(mathEditor)
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Inline equation"
      mainTooltip="Inline equation"
      icon={<Sigma size={20} />}
      isDisabled={latex === null}
      onClick={() => {
        if (!makeInlineEquation(mathEditor)) return
        // An empty equation opens its input, which holds the focus itself.
        if (latex !== '') editor.focus()
      }}
    />
  )
}

/** The toolbar contents: all inline formats, in toolbar order. */
export function CustomFormattingToolbar(): React.JSX.Element {
  return (
    <FormattingToolbar>
      <BasicTextStyleButton basicTextStyle="bold" />
      <BasicTextStyleButton basicTextStyle="italic" />
      <BasicTextStyleButton basicTextStyle="underline" />
      <BasicTextStyleButton basicTextStyle="strike" />
      <BasicTextStyleButton basicTextStyle="code" />
      <ScriptStyleButton type="superscript" />
      <ScriptStyleButton type="subscript" />
      <ColorMenuButton kind="text" />
      <ColorMenuButton kind="background" />
      <InlineEquationButton />
      <CreateLinkButton />
      <ClearFormatButton />
    </FormattingToolbar>
  )
}

/** Renders the custom toolbar as the editor's selection toolbar. Use inside a
 * `BlockNoteView` whose built-in `formattingToolbar` is disabled. */
export function EditorFormattingToolbar(): React.JSX.Element {
  return <FormattingToolbarController formattingToolbar={CustomFormattingToolbar} />
}
