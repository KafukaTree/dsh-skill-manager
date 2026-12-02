#!/usr/bin/env python3
"""Export the bundled design source with Python 3.10+ and Pen CLI 0.3.17."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree as ET


PACKAGE = Path(__file__).resolve().parents[1]
DEFAULT_BOARD = PACKAGE / 'design' / 'skill-manager.pen'
EMPTY_ART = {'emptySearch': 'skv-224', 'emptyLibrary': 'skv-247'}
COMPONENT_IDS = ('official-head', 'sm70', 'sm-r5-33', 'skv-282', 'skv-297', *EMPTY_ART.values())
GLYPH_CATALOG = 'design-glyph-catalog'
MENU_ACTIONS = {
    'add': ('sm-r5-33', {'sm-r5-19': 'local', 'sm-r5-23': 'tool', 'sm-r5-27': 'github', 'sm-r5-32': 'agent'}),
    'sort': ('skv-282', {'skv-277': 'updated', 'skv-279': 'az', 'skv-281': 'za'}),
    'row': ('skv-297', {'skv-290': 'detail', 'skv-293': 'file', 'skv-296': 'folder'}),
}
DIALOG_FRAMES = {
    'local': 'skv-378', 'tool': 'sm-r5-350', 'github': 'sm-r5-480',
    'tool-skills': 'sm-r5-439', 'github-skills': 'sm-r5-528', 'agent': 'sm-r5-57',
    'archive': 'sm-r5-196', 'review': 'skv-408', 'working': 'skv-425',
    'error': 'skv-478', 'conflict': 'skv-504',
}


def walk(roots):
    for node in roots:
        yield node
        yield from walk(node.get('children', ()))


def js(value, indent=None):
    return json.dumps(value, ensure_ascii=False, indent=indent, separators=None if indent else (',', ':'))


def native_export(board, nodes, icons):
    roots = [nodes[node_id] for node_id in COMPONENT_IDS]
    included_icons = {n['icon'] for n in walk(roots) if n['type'] == 'icon'}
    roots.extend(node for name, node in icons.items() if name not in included_icons)

    # The installed CLI 0.3.17 understands Pen 2.25, while the approved file uses
    # 2.26 page wrappers. Export the actual component subtrees as loose roots in
    # a private 2.25 document. Positions inside each component stay intact.
    projection = {
        'version': '2.25',
        'variables': board.get('variables', {}),
        'children': [dict(node, x=0, y=0) for node in roots],
    }
    if board.get('themes'):
        projection['themes'] = board['themes']
    pen = shutil.which(os.environ.get('PENX_PEN_CLI') or 'pen')
    if not pen:
        raise ValueError('pen CLI is required. Set PENX_PEN_CLI to the local executable or put pen on PATH.')
    with tempfile.TemporaryDirectory(prefix='dsh-skill-design-') as work:
        directory = Path(work)
        projected_file = directory / 'components.pen'
        projected_file.write_text(js(projection), encoding='utf-8')
        html_file = directory / 'components.html'
        root_ids = [node['id'] for node in roots]
        operation = f'Export({js(root_ids)}, "html-css", {js(str(html_file))})'
        command = 'execute(' + js({'input': operation}) + ')\nexit()\n'
        result = subprocess.run(
            [pen, 'interactive', '--in', str(projected_file), '--out', str(directory / 'session.pen')],
            cwd=work, input=command, capture_output=True, text=True, timeout=90, check=False,
        )
        # The interactive CLI exits with status 0 even for a rejected Export operation.
        if result.returncode or not html_file.is_file():
            detail = (result.stderr or result.stdout).strip()[-3500:]
            raise ValueError(f'Pen did not export the selected components.\n{detail}')
        html = html_file.read_text(encoding='utf-8')

    body = re.search(r'<body>(.*?)</body>', html, re.DOTALL)
    if body is None:
        raise ValueError('The Pen export has no HTML body.')
    # The CSS exporter writes one XHTML-compatible wrapper around these frame/icon roots.
    wrapper = ET.fromstring(body.group(1).strip())
    exported = {}

    def match(source, element):
        if element.get('data-pencil-name') != source['name']:
            raise ValueError(f'Unexpected exported node for {source["id"]}: {element.attrib}')
        exported[source['id']] = element
        if source['type'] != 'icon':
            for child, child_element in zip(source.get('children', []), element, strict=True):
                match(child, child_element)

    for root, element in zip(roots, wrapper, strict=True):
        match(root, element)
    return exported


def svg_shapes(exported):
    shapes = {}
    for element in exported.values():
        name = element.get('data-icon-name')
        if not name or name in shapes:
            continue
        if element.get('data-icon-set') != 'lucide':
            raise ValueError(f'Unexpected icon set for {name}')
        paths = []
        for child in element:
            if child.tag != '{http://www.w3.org/2000/svg}path' or set(child.attrib) - {'d', 'fill', 'fill-rule'}:
                raise ValueError(f'The Pen SVG for {name} uses an unhandled shape: {child.tag}, {child.attrib.keys()}')
            path = {'d': child.attrib['d']}
            if child.get('fill-rule'):
                path['fill-rule'] = child.get('fill-rule')
            paths.append(path)
        if not paths:
            raise ValueError(f'No native SVG geometry for {name}')
        shapes[name] = {'viewBox': element.attrib['viewBox'], 'paths': paths}
    return shapes


def content(element):
    return ''.join(element.itertext()).strip()


def export_menus(nodes, exported):
    menus = {}
    for key, (frame_id, actions) in MENU_ACTIONS.items():
        entries = []
        separator = False
        for child in nodes[frame_id]['children']:
            if child['type'] == 'rectangle':
                separator = True
                continue
            children = child['children']
            texts = [item['id'] for item in children if item['type'] == 'text']
            glyph = next((item['icon'] for item in children if item['type'] == 'icon'), None)
            entry = {'action': actions[child['id']], 'nodeId': child['id'], 'labelId': texts[0],
                     'label': content(exported[texts[0]]), 'icon': glyph}
            if len(texts) > 1:
                entry.update(descriptionId=texts[1], description=content(exported[texts[1]]))
            if separator:
                entry['separatorBefore'] = True
                separator = False
            entries.append(entry)
        if len(entries) != len(actions):
            raise ValueError(f'Menu {frame_id} no longer contains all configured actions.')
        menus[key] = entries
    return menus


# Semantic roles attached to matching exported nodes. Wrapper elements added below
# let each row have three independent focus targets and let the header wrap naturally.
HEADER_PARTS = {
    'official-head': ('header', None), 'sm41': ('h1', 'title'), 'sm42': ('p', 'description'),
    'sm45': ('div', 'actions'), 'sm-r5-10': ('button', 'directories'), 'sm-r5-9': ('span', 'directories-label'),
    'sm-r5-13': ('button', 'refresh'), 'sm-r5-12': ('span', 'refresh-label'),
    'sm-r5-7': ('div', 'split'), 'sm-r5-3': ('button', 'add'), 'sm-r5-2': ('span', 'add-label'),
    'sm-r5-6': ('button', 'add-menu'), 'sm-r5-4': ('span', 'divider'),
}
ROW_PARTS = {
    'sm70': ('div', None), 'sm70-tile': ('span', 'tile'), 'sm70-glyph': ('span', 'glyph'),
    'sm70-title': ('span', 'title'), 'sm70-description': ('span', 'description'),
    'sm70-more': ('button', 'more'), 'sm70-switch': ('button', 'switch'), 'sm70-thumb': ('span', 'thumb'),
}


def build_template(root_id, parts, name, nodes, exported):
    elements = {}

    def render(node):
        node_id = node['id']
        original = exported[node_id]
        tag, part = parts.get(node_id, ('span', None)) if node['type'] == 'icon' else parts[node_id]
        element = ET.Element(tag, {'data-pen-id': node_id})
        elements[node_id] = element
        if part:
            element.set('data-part', part)
        if tag == 'button':
            element.set('type', 'button')
        if node['type'] == 'icon':
            element.set('data-pen-icon', original.attrib['data-icon-name'])
            element.set('data-size', str(node['width']))
            element.set('aria-hidden', 'true')
        elif node['type'] == 'text':
            element.text = content(original)
        else:
            element.extend(render(child) for child in node.get('children', ()))
        return element

    root = render(nodes[root_id])
    root.set('class', f'sm-pen-{name}')
    if name == 'header':
        heading = ET.Element('div', {'data-part': 'heading'})
        for key in ('sm41', 'sm42'):
            root.remove(elements[key])
            heading.append(elements[key])
        root.insert(0, heading)
        elements['sm-r5-6'].attrib.update({'aria-label': nodes['sm-r5-6']['name'], 'aria-haspopup': 'menu', 'aria-expanded': 'false'})
        elements['sm-r5-4'].set('aria-hidden', 'true')
    else:
        open_skill = ET.Element('button', {'data-part': 'open', 'type': 'button'})
        copy = ET.Element('span', {'data-part': 'copy'})
        for key in ('sm70-tile', 'sm70-title', 'sm70-description'):
            root.remove(elements[key])
        open_skill.extend([elements['sm70-tile'], copy])
        copy.extend([elements['sm70-title'], elements['sm70-description']])
        root.insert(0, open_skill)
        elements['sm70-more'].attrib.update({'aria-label': nodes['sm70-more']['name'], 'aria-haspopup': 'menu'})
        elements['sm70-switch'].attrib.update({'role': 'switch', 'aria-label': nodes['sm70-switch']['name'], 'aria-checked': 'true'})
        elements['sm70-thumb'].set('aria-hidden', 'true')
    return ET.tostring(root, encoding='unicode', method='html')


def illustration(root_id, nodes, exported):
    # These small compositions have a fixed coordinate space. Keep the CSS
    # exported by Pen for every shape, with the original paints as fallbacks.
    paints = {'#E3E7EB': 'border-l1', '#F0F2F4': 'bg-layer-2', '#CAD0D5': 'border-l2',
              '#F6F7F8': 'bg-layer-2', '#D8DDE1': 'border-l1', '#E8EBED': 'border-l1'}

    def render(node):
        node_id = node['id']
        style = css_style(exported[node_id])
        for prop in ('background-color', 'border'):
            if prop in style:
                style[prop] = re.sub(r'#[a-f\d]+', lambda m: f'var(--dsw-alias-{paints[m[0].upper()]}, {m[0]})', style[prop], flags=re.I)
        attributes = {'data-pen-id': node_id}
        if node_id == root_id:
            style['position'] = 'relative'
            style.pop('top', None)
            style.pop('left', None)
            attributes.update({'aria-hidden': 'true', 'class': 'sm-pen-illustration'})
        if node['type'] == 'icon':
            attributes.update({'data-pen-icon': node['icon'], 'data-size': str(node['width'])})
            style['color'] = f'var(--dsw-alias-label-secondary, {node["fill"]})'
            style['display'] = 'inline-flex'
        attributes['style'] = ';'.join(f'{key}:{value}' for key, value in style.items())
        element = ET.Element('div', attributes)
        element.extend(render(child) for child in node.get('children', ()))
        return element

    return ET.tostring(render(nodes[root_id]), encoding='unicode', method='html')


RUNTIME = '''
const textById = new Map()
for (const [text, ...nodeIds] of textGroups) {
  for (const id of nodeIds) textById.set(id, text)
}

export function designText(id, fallback = '') {
  return textById.get(id) ?? fallback
}

const aliases = {
  add: 'plus', refresh: 'refresh-cw', directories: 'folder-cog', more: 'ellipsis',
  back: 'arrow-left', close: 'x', local: 'upload', tool: 'monitor', github: 'git-branch',
  agent: 'bot', file: 'file-text', archive: 'file-archive', external: 'external-link',
  lock: 'lock-keyhole', success: 'circle-check', warning: 'circle-alert',
}

// Geometry comes from the native Pen HTML export. The host supplies the paint color.
export function icon(name, size = 18) {
  const key = Object.hasOwn(aliases, name) ? aliases[name] : name
  const glyph = Object.hasOwn(glyphs, key) ? key : 'file-text'
  const shape = glyphs[glyph]
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('data-icon-name', glyph)
  svg.setAttribute('viewBox', shape.viewBox)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  for (const attrs of shape.paths) {
    const path = document.createElementNS(ns, 'path')
    for (const [attribute, value] of Object.entries(attrs)) path.setAttribute(attribute, value)
    svg.append(path)
  }
  return svg
}

export function skillAppearance(name) {
  return Object.hasOwn(appearances, name) ? appearances[name] : { icon: 'file-text', color: 'var(--sm-muted)' }
}

// Only trusted, build-time Pen markup reaches these templates. Runtime skill data
// is applied by the caller using textContent and DOM properties on a fresh clone.
const templates = new Map()
export function designFragment(name) {
  if (!Object.hasOwn(markup, name)) throw new RangeError(`Unknown design fragment: ${name}`)
  let template = templates.get(name)
  if (!template) {
    template = document.createElement('template')
    template.innerHTML = markup[name]
    for (const slot of template.content.querySelectorAll('[data-pen-icon]')) {
      slot.append(icon(slot.dataset.penIcon, Number(slot.dataset.size)))
    }
    templates.set(name, template)
  }
  return template.content.firstElementChild.cloneNode(true)
}
'''


def module(board, source_file, revision, nodes, icons, exported):
    groups = defaultdict(list)
    for node in nodes.values():
        if node['type'] == 'text':
            groups[node['content']].append(node['id'])
    shapes = svg_shapes(exported)
    if set(shapes) != set(icons):
        raise ValueError('Exported SVG inventory differs from the product node inventory.')
    appearances = {}
    for row in nodes['sm113']['children']:
        for child in row.get('children', []):
            if child.get('name') == '技能图标':
                glyph, = child['children']
                appearances[row['name']] = {'icon': glyph['icon'], 'color': glyph['fill']}
    metadata = {'file': source_file.name, 'version': board['version'], 'revision': revision, 'exportFormat': 'html-css'}
    markup = {
        'header': build_template('official-head', HEADER_PARTS, 'header', nodes, exported),
        'row': build_template('sm70', ROW_PARTS, 'row', nodes, exported),
        **{name: illustration(node_id, nodes, exported) for name, node_id in EMPTY_ART.items()},
    }
    group_lines = ',\n'.join('  ' + js([text, *ids]) for text, ids in groups.items())
    return '\n\n'.join([
        '// Generated by scripts/export-design.py from the saved Pen board.',
        'export const designSource = ' + js(metadata, 2),
        'export const designMenus = ' + js(export_menus(nodes, exported), 2),
        'const markup = ' + js(markup, 2),
        'const appearances = ' + js(appearances, 2),
        'const textGroups = [\n' + group_lines + '\n]',
        'const glyphs = ' + js(shapes, 2),
        RUNTIME.strip(),
    ]) + '\n'


def css_style(element):
    return dict(part.strip().split(': ', 1) for part in element.get('style', '').split(';') if part.strip())


def rule(selector, values):
    return selector + ' {\n' + ''.join(f'  {name}: {value};\n' for name, value in values.items()) + '}\n'


def stylesheet(board, revision, nodes, exported):
    styles = {node_id: css_style(node) for node_id, node in exported.items()}
    variables = {key: value['value'] for key, value in board['variables'].items()}

    def number(node_id, prop):
        return nodes[node_id][prop]

    def px(value):
        return f'{value:g}px'

    def geom(node_id, prop):
        return px(number(node_id, prop))

    native_tokens = {
        'bg': ('bg-layer-1', variables['--surface']), 'ink': ('label-primary', variables['--foreground']),
        'muted': ('label-secondary', variables['--muted-foreground']), 'line': ('border-l1', variables['--border']),
        'soft': ('bg-layer-2', variables['--disabled-background']), 'overlay': ('bg-overlay', variables['--popover']),
        'control-line': ('border-l2', variables['--control-border']), 'focus': ('label-secondary', variables['--ring']),
        'primary': ('label-primary', nodes['sm-r5-7']['fill']), 'on-primary': ('bg-layer-1', variables['--primary-foreground']),
        'switch-off': ('border-l2', nodes['sm110-switch']['fill']), 'switch-on': ('label-primary', nodes['sm70-switch']['fill']),
    }
    tokens = {f'--sm-{key}': f'var(--dsw-alias-{host}, {fallback})' for key, (host, fallback) in native_tokens.items()}
    for step in (4, 8, 12, 16):
        tokens[f'--sm-space-{step}'] = px(variables[f'--space-{step}'])
    tokens.update({
        '--sm-control-h': styles['sm-r5-13']['height'], '--sm-radius': px(variables['--radius-control']),
        '--sm-font': f'"{variables["--font-sans"]}", system-ui, sans-serif',
        '--sm-font-mono': f'"{variables["--font-mono"]}", ui-monospace, monospace',
        '--sm-content-width': styles['official-head']['width'], '--sm-header-h': styles['official-head']['height'],
        '--sm-row-h': styles['sm70']['height'], '--sm-row-gap': px(number('sm78', 'y') - number('sm70', 'y') - number('sm70', 'height')),
        '--sm-search-h': geom('sm56', 'height'), '--sm-search-radius': geom('sm56', 'cornerRadius'),
        '--sm-menu-add-w': styles['sm-r5-33']['width'], '--sm-menu-sort-w': styles['skv-282']['width'],
        '--sm-menu-row-w': styles['skv-297']['width'], '--sm-menu-shadow': styles['sm-r5-33']['box-shadow'],
    })
    css = [f'/* Generated by scripts/export-design.py from Pen revision {revision}. */\n', rule('.sm-design', tokens)]
    for view, node_id in DIALOG_FRAMES.items():
        frame = nodes[node_id]
        shadows = [f'{px(s["offset"]["x"])} {px(s["offset"]["y"])} {px(s["blur"])} {s["color"]}' for s in frame['effect']]
        css.append(rule(f'.sm-flow[data-view="{view}"]', {
            '--smf-width': px(frame['width']), '--smf-min-height': px(frame['height']),
            '--sm-dialog-radius': px(frame['cornerRadius']), '--sm-dialog-shadow': ', '.join(shadows),
        }))

    # Keep the native component typography, borders and corner radii. Paints are
    # inherited from DSH so the same controls respond to a live theme switch.
    muted = {nodes['sm70-description']['fill'].upper()}
    dim = {nodes['sm-r5-9']['fill'].upper()}
    for group, parts in [('header', HEADER_PARTS), ('row', ROW_PARTS)]:
        for node_id, (_, part) in parts.items():
            if not part:
                continue
            style = styles[node_id]
            kept = {key: style[key] for key in ('font-family', 'font-size', 'font-weight', 'text-align', 'border-radius') if key in style}
            if 'border' in style:
                kept['border'] = re.sub(r'#[a-f\d]+', 'var(--sm-line)', style['border'], flags=re.I)
            if 'color' in style:
                color = style['color'].upper()
                role = 'on-primary' if color == '#FFFFFF' else 'muted' if color in muted else 'ink'
                kept['color'] = f'var(--sm-{role})'
                if color in dim:
                    kept['color'] = f'var(--dsw-alias-label-primary, {style["color"]})'
            if 'background-color' in style:
                surfaces = {'split': '--sm-primary', 'switch': '--sm-switch-off', 'thumb': '--sm-on-primary'}
                kept['background-color'] = f'var({surfaces.get(part, "--sm-bg")})'
                if part == 'divider':
                    kept['background-color'] = 'color-mix(in srgb, var(--sm-on-primary) 32%, var(--sm-primary))'
            if kept:
                css.append(rule(f'.sm-pen-{group} [data-part="{part}"]', kept))

    action_gap = number('sm-r5-13', 'x') - number('sm-r5-10', 'width')
    row_gap = number('sm70-switch', 'x') - number('sm70-more', 'x') - number('sm70-more', 'width')
    copy_gap = number('sm70-title', 'x') - number('sm70-tile', 'width')
    label_gap = number('sm-r5-9', 'x') - number('sm-r5-8', 'x') - number('sm-r5-8', 'width')
    title_leading = 1.4
    header_leading = number('sm42', 'y') - number('sm41', 'y') - number('sm41', 'fontSize') * title_leading
    row_leading = number('sm70-description', 'y') - number('sm70-title', 'y') - number('sm70-title', 'fontSize') * title_leading
    css.append(f'''
.sm-pen-header, .sm-pen-row, .sm-pen-header *, .sm-pen-row * {{ box-sizing: border-box; }}
.sm-pen-header, .sm-pen-row {{ color: var(--sm-ink); font-family: var(--sm-font); }}
.sm-pen-header button, .sm-pen-row button {{
  appearance: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: normal;
  cursor: pointer;
}}
.sm-pen-header button:focus-visible, .sm-pen-row button:focus-visible {{
  outline: {px(variables['--ring-width'])} solid var(--sm-focus);
  outline-offset: 2px;
}}
.sm-pen-header button:disabled, .sm-pen-row button:disabled {{ opacity: .55; cursor: default; }}
.sm-pen-header [data-pen-icon], .sm-pen-row [data-pen-icon] {{ display: inline-flex; flex: none; }}
.sm-pen-header {{
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  column-gap: var(--sm-space-16);
  row-gap: var(--sm-space-12);
  min-height: var(--sm-header-h);
}}
.sm-pen-header [data-part="heading"] {{ flex: 1 1 18rem; min-width: 0; }}
.sm-pen-header [data-part="title"], .sm-pen-header [data-part="description"] {{ margin: 0; line-height: {title_leading}; }}
.sm-pen-header [data-part="description"] {{ margin-top: {px(header_leading)}; }}
.sm-pen-header [data-part="actions"] {{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: {px(action_gap)};
  max-width: 100%;
  margin-top: {geom('sm45', 'y')};
}}
.sm-pen-header button {{
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: {px(label_gap)};
  height: var(--sm-control-h);
  white-space: nowrap;
}}
.sm-pen-header [data-part="directories"] {{ min-width: {styles['sm-r5-10']['width']}; }}
.sm-pen-header [data-part="refresh"] {{ min-width: {styles['sm-r5-13']['width']}; }}
.sm-pen-header [data-part="split"] {{ display: inline-flex; color: var(--sm-on-primary); }}
.sm-pen-header [data-part="add"] {{ min-width: {styles['sm-r5-3']['width']}; border-radius: inherit; }}
.sm-pen-header [data-part="add-menu"] {{ position: relative; width: {styles['sm-r5-6']['width']}; border-radius: inherit; }}
.sm-pen-header [data-part="divider"] {{
  position: absolute;
  inset-inline-start: 0;
  width: {styles['sm-r5-4']['width']};
  height: {styles['sm-r5-4']['height']};
}}
.sm-pen-header :is([data-part="directories"], [data-part="refresh"]):hover:enabled,
.sm-pen-row [data-part="more"]:hover:enabled {{ background: var(--sm-soft); }}
.sm-pen-header :is([data-part="add"], [data-part="add-menu"]):hover:enabled,
.sm-pen-header [data-part="add-menu"][aria-expanded="true"] {{ background: color-mix(in srgb, var(--sm-on-primary) 13%, var(--sm-primary)); }}
.sm-pen-row {{
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: clamp(var(--sm-space-8), 2.5%, {px(row_gap)});
  min-height: var(--sm-row-h);
}}
.sm-pen-row [data-part="open"] {{
  display: flex;
  align-items: center;
  gap: {px(copy_gap)};
  min-width: 0;
  min-height: var(--sm-row-h);
  text-align: start;
  border-radius: var(--sm-radius);
}}
.sm-pen-row [data-part="open"]:hover:enabled [data-part="title"] {{ text-decoration: underline; text-underline-offset: .16em; }}
.sm-pen-row [data-part="tile"] {{
  display: grid;
  flex: none;
  place-items: center;
  width: {styles['sm70-tile']['width']};
  height: {styles['sm70-tile']['height']};
}}
.sm-pen-row [data-part="copy"] {{ display: grid; gap: {px(row_leading)}; min-width: 0; }}
.sm-pen-row :is([data-part="title"], [data-part="description"]) {{
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: {title_leading};
}}
.sm-pen-row [data-part="more"] {{
  display: grid;
  place-items: center;
  width: {styles['sm70-more']['width']};
  height: {styles['sm70-more']['height']};
  border-radius: {px(variables['--radius-inset'])};
  color: var(--sm-muted);
}}
.sm-pen-row [data-part="switch"] {{
  position: relative;
  width: {styles['sm70-switch']['width']};
  height: {styles['sm70-switch']['height']};
}}
.sm-pen-row [data-part="switch"][aria-checked="true"] {{ background: var(--sm-switch-on); }}
.sm-pen-row [data-part="thumb"] {{
  display: block;
  position: absolute;
  inset-inline-start: {geom('sm110-thumb', 'x')};
  top: {styles['sm70-thumb']['top']};
  width: {styles['sm70-thumb']['width']};
  height: {styles['sm70-thumb']['height']};
}}
.sm-pen-row [aria-checked="true"] [data-part="thumb"] {{ inset-inline-start: {geom('sm70-thumb', 'x')}; }}
'''.strip() + '\n')
    return '\n'.join(css)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('board', nargs='?', type=Path, default=DEFAULT_BOARD,
                        help='Path to a copy of the bundled design source (default: design/skill-manager.pen).')
    parser.add_argument('--check', action='store_true', help='Render again and verify the packaged files byte for byte.')
    args = parser.parse_args()
    raw = args.board.read_bytes()
    revision = hashlib.sha256(raw).hexdigest()
    board = json.loads(raw)
    nodes = {n['id']: n for n in walk(board['children'])}
    component_nodes = walk(nodes[node_id] for node_id in COMPONENT_IDS)
    icons = {node['icon']: node for node in component_nodes if node['type'] == 'icon'}
    for node in nodes[GLYPH_CATALOG]['children']:
        if node['type'] != 'icon' or node['icon'] in icons:
            raise ValueError(f'Unexpected or duplicate icon in the glyph catalog: {node["id"]}')
        icons[node['icon']] = node
    exported = native_export(board, nodes, icons)
    outputs = {
        PACKAGE / 'design.mjs': module(board, args.board, revision, nodes, icons, exported),
        PACKAGE / 'design.css': stylesheet(board, revision, nodes, exported),
    }
    for path, text in outputs.items():
        data = text.encode('utf-8')
        saved = path.read_bytes() if path.is_file() else None
        if saved == data:
            continue
        if args.check:
            previous = hashlib.sha256(saved).hexdigest() if saved is not None else 'missing'
            expected = hashlib.sha256(data).hexdigest()
            raise SystemExit(f'{path.name} differs for Pen revision {revision}.\n'
                             f'Saved {previous}\nGenerated {expected}\nRun without --check to regenerate it.')
        # Watchers and independent check processes should always read a complete file.
        with tempfile.TemporaryDirectory(prefix='.design-export-', dir=path.parent) as work:
            staged = Path(work) / path.name
            staged.write_bytes(data)
            staged.replace(path)
    print(f'{"Verified" if args.check else "Exported"} {len(COMPONENT_IDS)} native components and {len(icons)} SVG icons from {revision}')


if __name__ == '__main__':
    main()
