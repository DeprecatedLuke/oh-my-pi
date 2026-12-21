Some edited tool-call JSON files failed validation:

{% for error in errors %}
- {{ error }}
{% endfor %}

Fix each listed file so it is valid JSON with `{ "name": "<tool>", "arguments": { ... } }` (or delete/empty the file if that tool call should be removed), then confirm when done.
