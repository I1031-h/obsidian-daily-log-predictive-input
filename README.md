# Daily Log Predictive Input

Obsidian plugin that predicts frequent daily-note log entries from past timed logs.

When a line starts with a time such as `14:32 `, candidate chips appear. Typing a category such as `美容` narrows the candidates. Numeric patterns are generalized, so past entries like `美容:ケノン/6回目` and `美容:ケノン/7回目` can predict `美容:ケノン/8回目`.

By default it reads Markdown files under `デイリーノート` and excludes `R18`. Both folders can be changed in the plugin settings.

Install with BRAT using this repository, then enable the plugin in Obsidian settings.
