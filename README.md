# Tabbed Views

Sub tabs for Home Assistant dashboards, where every sub tab is a full dashboard view.

Each tab has its own sections, badges and cards, and you edit them right on the page with Home Assistant's own controls. There are no cards nested inside a pop-up editor.

![A dashboard with a second row of tabs below the main tabs](images/view.png)

## Install

[![Open your Home Assistant instance and open this repository in HACS.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=Cerothen&repository=ha-tabbed-views&category=plugin)

1. Select the button above and add the repository.
2. Select **Download**, then refresh your browser.

You need [HACS](https://hacs.xyz) and Home Assistant 2026.12 or later.

<details>
<summary>Add it to HACS by hand</summary>

In HACS, open **⋮ → Custom repositories**, add `https://github.com/Cerothen/ha-tabbed-views` with the type **Dashboard**, then download **Tabbed Views**.
</details>

<details>
<summary>Install without HACS</summary>

1. Copy `dist/ha-tabbed-views.js` to your `config/www` folder. If you had to create `www`, restart Home Assistant.
2. Under **Settings → Dashboards → ⋮ → Resources**, add `/local/ha-tabbed-views.js?v=1` as a **JavaScript module**.
3. Refresh your browser. After an update, change `v=1` to `v=2` and so on.
</details>

## Get started

You don't need any YAML. Open your dashboard, go into edit mode, and then:

1. Add a card to any page and search for **Tabbed Views**.
2. Choose what to add sub tabs to:
   - **A new main tab** starts empty.
   - **This page** turns the page you are on into a main tab. Its cards move to the first sub tab, and its address stays the same.
3. Name the tabs and select **Save**.

The card sets everything up, takes you there and removes itself. You can undo it with Home Assistant's undo button.

![The setup form, opened from the card picker](images/setup.png)

From then on, use the tab bar in edit mode:

- **+** adds a sub tab, either new or from a view you already have.
- **The pencil** on the current tab opens its settings.
- **The handle** on the current tab lets you drag it to a new place.
- **The palette** opens the tab bar settings. **New main tab with sub tabs** is there too.

![Edit mode, with Home Assistant's own section and card controls inside a sub tab](images/edit.png)

### With YAML

If you prefer YAML, add a main tab and at least one sub tab under `views:` in the raw configuration editor.

```yaml
  - title: Downstairs
    path: downstairs
    icon: mdi:home-floor-g
    type: custom:subtabs-view
    subtabs:
      - view: downstairs-living

  - title: Living
    path: downstairs-living
    icon: mdi:sofa
    visible: false
    type: sections
    sections:
      - type: grid
        cards: []
```

There is a longer example in [`examples/basic.yaml`](examples/basic.yaml).

## How it works

A sub tab is a normal view in the same dashboard. `visible: false` keeps it out of the main tabs, and the main tab refers to it by its `path`. The add-on draws the tab bar and asks Home Assistant to draw the view.

Your cards are never stored in the add-on. If you remove it, every view is still there.

## Options

All of these can be set visually. They are listed for people who prefer YAML.

### Main tab

| Option | Default | Description |
|---|---|---|
| `type` | | `custom:subtabs-view` |
| `subtabs` | | List of sub tabs, in order |
| `bar` | | Look of the tab bar |
| `default_tab` | first visible | `path` of the tab to open on. Accepts a template |
| `remember` | `url` | `url` keeps the tab in the address, `browser` also remembers it on this device, `none` turns both off |
| `swipe` | `false` | Swipe between tabs on a touch screen |
| `hide_single` | `false` | Hide the bar when only one tab is visible. YAML only |
| `renderer` | `native` | `basic` or `links` forces a fallback. YAML only |

### Sub tab

| Option | Description |
|---|---|
| `view` | `path` of the view to show. Required |
| `name`, `icon` | Replace the view's own title and icon. Accept templates |
| `color` | Color of this tab. Accepts templates |
| `badge` | Number, short text, or `on` for a dot. `0` or empty hides it. Accepts templates |
| `badge_color` | Badge color. Accepts templates |
| `visibility` | List of conditions, the same as for cards. All must be met |
| `hold_action`, `double_tap_action` | Any Home Assistant action |

### Tab bar

| Option | Default | Values |
|---|---|---|
| `style` | `pill` | `pill`, `segmented`, `chips`, `underline` |
| `align` | `center` | `start`, `center`, `end`, `stretch` |
| `display` | `both` | `both`, `stacked`, `icon`, `label` |
| `position` | `top` | `top`, `bottom` |
| `display_narrow`, `position_narrow` | | The same values, for phones |
| `sticky` | `true` | Keep the bar in view while scrolling |
| `accent`, `background`, `text`, `active_background`, `active_text` | theme | A Home Assistant color name or any CSS color. Accept templates |
| `height`, `font_size`, `icon_size`, `radius`, `tab_radius`, `gap` | | Number of pixels or any CSS size |

A theme can set the same things for every dashboard with `subtabs-accent`, `subtabs-background`, `subtabs-text`, `subtabs-active-background`, `subtabs-active-text`, `subtabs-height`, `subtabs-font-size`, `subtabs-icon-size`, `subtabs-bar-radius`, `subtabs-tab-radius` and `subtabs-gap`.

### Templates and conditions

```yaml
subtabs:
  - view: downstairs-kitchen
    badge: "{{ states.light | selectattr('state', 'eq', 'on') | list | count }}"
  - view: downstairs-guests
    name: "{{ states('input_text.guest_name') }}"
    visibility:
      - condition: state
        entity: input_boolean.guests
        state: "on"
```

Templates can use `user`, `user_id`, `is_admin` and `tab` (the tab's `path`).

Hiding a tab is not access control. Anyone who knows the address of the view can open it.

## If something goes wrong

The add-on uses parts of Home Assistant that can change between releases. It checks each one and falls back in steps.

| Problem | What happens |
|---|---|
| Home Assistant's view can't be shown | The cards are drawn in a simpler, read-only layout |
| That fails too | You get links that open each sub tab as its own page |
| The visual editors aren't available | Settings use plain form fields |
| A view was renamed or deleted | Edit mode shows a repair screen |
| A template or condition has an error | The tab stays visible with its normal name |
| The add-on's file is missing | The main tab shows an error. Every sub tab is still listed in edit mode |

To force a fallback, add `?subtabs=basic`, `?subtabs=links` or `?subtabs=plain` to the address.

Before each change to tabs or the bar, a copy of the dashboard is kept in your browser. You can restore any of the last five under **Tab bar settings → Recovery**. Changes to cards are not copied there, so use Home Assistant's undo button for those.

## Good to know

- In edit mode, Home Assistant lists the hidden sub tab views in the top row.
- A sub tab uses the theme and background of its main tab.
- A view with sub tabs can't be a sub tab itself.

Tested on Home Assistant 2026.12.4 and 2027.1.0b0. Please [report problems](https://github.com/Cerothen/ha-tabbed-views/issues) with your Home Assistant version and any errors from the browser console.

## License

[Apache License 2.0](LICENSE)
