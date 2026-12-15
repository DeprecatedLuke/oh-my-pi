{{ instructions }}
{% if aliases %}

# Tool names

The tools named in these instructions are available as: {% for alias in aliases sep "; " %}`{{ alias.from }}` is {% for to in alias.to sep ", " %}`mcp_ide-tools_{{ to }}`{% endfor %}{% endfor %}.
{% elif noTools %}

# Tools

No workspace or built-in tools are available for this request. Do not invoke any tools (file read, search, edit, command, fetch, browser, or subagent tools); answer directly from the prompt alone.
{% endif %}
