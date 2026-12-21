`{{ toolName }}` finished after the previous turn was interrupted. This is its result; the call already ran.
<tool_result name="{{ toolName }}"{% if isError %} error="true"{% endif %}>
