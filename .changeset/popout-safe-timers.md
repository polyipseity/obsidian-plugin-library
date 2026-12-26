---
"@polyipseity/obsidian-plugin-library": minor
---

The inject timer functions keep timers started in a popout window running after it closes. The new `clearTimeout`, `clearInterval`, and `cancelAnimationFrame` exports cancel timers and frames in the window that holds them. Handlers that are not functions, such as strings, now run in the main window. (by [@janah01](https://github.com/janah01))
