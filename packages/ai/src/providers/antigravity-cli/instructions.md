{{ instructions }}
{% if aliases %}

# Tool names

The tools named in these instructions are available as: {% for alias in aliases sep "; " %}`{{ alias.from }}` is {% for to in alias.to sep ", " %}`mcp_ide-tools_{{ to }}`{% endfor %}{% endfor %}.
{% endif %}
