import { createStyleSpec, type StyleSpec } from '@blocknote/core'

type ScriptStyleConfig = { type: 'superscript' | 'subscript'; propSchema: 'boolean' }

/**
 * Superscript and subscript as boolean text styles, shown with the browser's
 * own `<sup>`/`<sub>` elements and written to the file as that HTML — markdown
 * has no native syntax for them and Obsidian renders inline HTML. On load the
 * tags are parsed straight back into the styles; on save `colorMarks` carries
 * them through the lossy markdown converter (⟦s⟧/⟦u⟧ sentinels → tags).
 */
function scriptStyle(
  type: ScriptStyleConfig['type'],
  tag: 'sup' | 'sub'
): StyleSpec<ScriptStyleConfig> {
  const tagName = tag.toUpperCase()
  // `contentDOM` is the element the text goes into — the same element, which
  // is also what the editor draws and what the export path (markdown, copy)
  // requires to be present.
  const element = (): { dom: HTMLElement; contentDOM: HTMLElement } => {
    const dom = document.createElement(tag)
    return { dom, contentDOM: dom }
  }
  return createStyleSpec(
    { type, propSchema: 'boolean' },
    {
      render: element,
      toExternalHTML: element,
      parse: (element) => (element.tagName === tagName ? true : undefined)
    }
  )
}

export const SuperscriptSpec = scriptStyle('superscript', 'sup')
export const SubscriptSpec = scriptStyle('subscript', 'sub')
