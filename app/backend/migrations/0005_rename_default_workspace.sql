-- Only rename the built-in name, not a name the owner has customized.
UPDATE facai.workspaces
SET name = '搞钱办'
WHERE slug = 'studio' AND name = '发财总局';
