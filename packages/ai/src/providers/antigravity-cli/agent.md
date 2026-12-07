---
name: {{ name }}
description: Coding agent for this workspace.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
---
{{ instructions }}
{% if aliases %}

# Tool names

Tools named in these instructions are available as: {% for alias in aliases sep "; " %}`{{ alias.from }}` is {% for to in alias.to sep ", " %}`{{ to }}`{% endfor %}{% endfor %}.
{% endif %}
