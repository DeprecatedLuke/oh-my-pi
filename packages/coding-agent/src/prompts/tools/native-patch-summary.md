{% if unchanged %}
No changes to apply.
{% endif %}
{% if applied %}
automatically applied:
{% for patch in applied %}
- {{patch.repoLabel}}: {{patch.patchId}}{% if patch.message %} ({{patch.message}}){% endif %}
{% endfor %}
{% endif %}
{% if pending %}
pending patches:
{% for patch in pending %}
- {{patch.repoLabel}}: {{patch.uri}}{% if patch.error %} — {{patch.error}}{% endif %}
{% endfor %}
Apply them with the `patch` tool once the target repo is clean.
{% endif %}
{% if conflicted %}
conflicted patches:
{% for patch in conflicted %}
- {{patch.repoLabel}}: {{patch.uri}} — {{patch.error}}
{% endfor %}
Resolve the conflict markers in the target files (or edit the `patch://<id>/<file>` of a file without markers), then reapply with the `patch` tool.
{% endif %}
{% if failed %}
failed patches:
{% for patch in failed %}
- {{patch.repoLabel}}: {{patch.uri}} — {{patch.error}}
{% endfor %}
Inspect them with the `patch` tool, edit and reapply.
{% endif %}
{% if recovered %}
<system-notification>Recovery patches preserved {{outcome}} task edits of {{task}} in the durable native patch store:
{% for patch in recovered %}
- {{patch.repoLabel}}: {{patch.uri}}
{% endfor %}
Inspect or apply them with the `patch` tool, or edit their patch:// files first.</system-notification>
{% endif %}
{% if recoveryEmpty %}
<system-notification>The {{outcome}} task {{task}} has no recovery patch: it changed no files. Restart from the original assignment instead of searching session artifact directories for one.</system-notification>
{% endif %}
{% if recoveryFailed %}
<system-notification>Edits of the {{outcome}} task {{task}} could not all be stored as recovery patches: {{recoveryError}}. Restart from the original assignment for the missing ones.</system-notification>
{% endif %}
