# Accessible Confirm Labels on Project Suggestions (#187)

## Criteria

- [criterion:BUG-187-1] Confirm buttons in `ProjectSuggestionsStrip` and `ProjectSuggestedInboxCard` include their visible label (`Add to Project` or `Adding...`) verbatim inside their accessible name while identifying the target Project (and Document on Inbox cards), and `@axe-core/playwright` reports zero serious `label-content-name-mismatch` violations on Reader Documents with a Project suggestion and Project detail Inbox suggestion cards.
