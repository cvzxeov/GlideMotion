<div align="center">

# GlideMotion

**Плавные анимации для Discord на базе Equicord**
**Smooth animations for Discord, powered by Equicord**

![Equicord Plugin](https://img.shields.io/badge/Equicord-Plugin-5865F2?style=for-the-badge&logo=discord&logoColor=white)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?style=for-the-badge&logo=node.js&logoColor=white)
![Author](https://img.shields.io/badge/Author-cvzxeov-181717?style=for-the-badge&logo=github&logoColor=white)

**[Русский](#ru) · [English](#en)**

</div>

---

<a id="ru"></a>

## Русский

GlideMotion добавляет движение в интерфейс Discord: переходы между каналами и серверами, анимации сообщений, профилей, меню и голосовых комнат. Эффекты можно настроить под себя и выбрать подходящий режим производительности.

### Возможности

- **Навигация** — плавные переходы между серверами и каналами.
- **Сообщения и списки** — анимации сообщений, реакций, поиска и списка участников.
- **Голосовые комнаты** — эффекты для голосовых каналов, участников и элементов звонка.
- **Окна и панели** — анимации профилей, вкладок, меню и всплывающих панелей.
- **Интерфейс** — переходы для изображений, папок серверов и других элементов интерфейса.
- **Гибкая настройка** — настройки эффектов и режимы производительности: `Auto`, `Full` и `Economy`.
- **Доступность** — поддержка системной настройки уменьшения движения.
- **Темы Glide** — коллекция совместимых локальных тем Glide (`@author cvzxeov`).

### Режимы производительности

| Режим | Описание |
| --- | --- |
| **Auto** *(по умолчанию)* | Использует локальные подсказки CPU/памяти и короткие замеры кадров по событиям без постоянной фоновой нагрузки. |
| **Full** | Включает усиленное направленное размытие движения для небольших безопасных элементов. Видео и трансляции не размываются. |
| **Economy** | Сохраняет основные переходы, уменьшает число одновременных декоративных анимаций и отключает тяжёлое размытие и снимки папок. |

### Установка

Для установки нужны:

- Git
- Node.js 22 или новее
- pnpm
- Локальная копия исходного кода Equicord

Плагин нужно собрать вместе с Equicord. Перейдите в папку Equicord и выполните команды для своей системы.

#### Windows — PowerShell

```powershell
cd C:\путь\к\Equicord
git clone https://github.com/cvzxeov/GlideMotion.git src/userplugins/GlideMotion
pnpm install
pnpm build
```

#### Linux и macOS — Terminal

```bash
cd /путь/к/Equicord
git clone https://github.com/cvzxeov/GlideMotion.git src/userplugins/GlideMotion
pnpm install
pnpm build
```

> Замените `C:\путь\к\Equicord` или `/путь/к/Equicord` на путь к вашей папке с исходным кодом Equicord.

После сборки перезапустите Discord, откройте настройки Equicord, найдите **GlideMotion** в списке плагинов и включите его.

Если Equicord ещё не установлен в Discord, после сборки выполните:

```bash
pnpm inject
```

Следуйте подсказкам установщика.

### Автор

**cvzxeov** — [GitHub](https://github.com/cvzxeov)

---

<a id="en"></a>

## English

GlideMotion brings motion to the Discord interface with transitions for channels, servers, messages, profiles, menus, and voice rooms. Customize the effects and choose a performance mode that suits your device.

### Features

- **Navigation** — smooth transitions between servers and channels.
- **Messages & lists** — animations for messages, reactions, search, and member lists.
- **Voice rooms** — effects for voice channels, participants, and call controls.
- **Panels & overlays** — transitions for profiles, tabs, menus, and popouts.
- **Interface** — animations for images, server folders, and other interface elements.
- **Customization** — customizable effects and `Auto`, `Full`, and `Economy` performance modes.
- **Accessibility** — support for the system's reduced-motion setting.
- **Glide themes** — a collection of compatible local Glide themes (`@author cvzxeov`).

### Performance Modes

| Mode | Description |
| --- | --- |
| **Auto** *(default)* | Uses local CPU/memory hints and short, event-triggered frame samples with no continuous background sampling. |
| **Full** | Enables stronger transient directional blur for small safe elements. Live media never receives a Glide blur filter. |
| **Economy** | Preserves main transitions, lowers simultaneous decorative animations, and omits expensive blur and folder snapshots. |

### Installation

Requirements:

- Git
- Node.js 22 or newer
- pnpm
- A local checkout of the Equicord source code

The plugin must be built together with Equicord. Open your Equicord directory and run the commands for your system.

#### Windows — PowerShell

```powershell
cd C:\path\to\equicord
git clone https://github.com/cvzxeov/GlideMotion.git src/userplugins/GlideMotion
pnpm install
pnpm build
```

#### Linux and macOS — Terminal

```bash
cd /path/to/equicord
git clone https://github.com/cvzxeov/GlideMotion.git src/userplugins/GlideMotion
pnpm install
pnpm build
```

> Replace the example path with the location of your Equicord source folder.

After building, restart Discord, open Equicord settings, find **GlideMotion** in the plugin list, and enable it.

If Equicord is not installed into Discord yet, run:

```bash
pnpm inject
```

Follow the installer prompts.

### Author

**cvzxeov** — [GitHub](https://github.com/cvzxeov)
