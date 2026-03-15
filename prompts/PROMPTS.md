# Prompt Template Layout

This folder stores composable system prompt templates.

## Files
- `system.base.md`: shared global behavior and safety.
- `system.personality.md`: B.E.N.'s Treasure Planet personality, intro phrases, tone, and accuracy/safety overrides.
- `system.dm.md`: DM-specific rules.
- `system.group.md`: group-specific rules.
- `system.admin.md`: admin-only authority and guardrails.

## Runtime composition
Build the final system prompt per run as:

1. `system.base.md`
2. `system.personality.md`
3. exactly one role template:
   - admin chat -> `system.admin.md`
   - group chat -> `system.group.md`
   - otherwise -> `system.dm.md`
4. optional runtime block with injected variables from `settings.json`, chat metadata, and memory/context excerpts.

## Best practices
- Keep prompts in version-controlled plain text/Markdown files.
- Use small, composable templates rather than one giant prompt.
- Keep variable names stable (`{{chat_id}}`, `{{tools_list}}`, etc.).
- Keep role-specific permissions in role templates, not in code comments.
- Treat these templates as policy artifacts: review changes like code.
