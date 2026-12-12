Your `yield` recorded; {{ count }} background job{{ "s" if multiple }} you own {% if multiple %}are{% else %}is{% endif %} still running: {{ jobs }}.

{% if workPool %}
This run completes once they settle. Need the outcome? Use `wait`. No longer needed? Write `proc://<id>/kill` with empty `content` to cancel it.
{% else %}
This run completes only after these jobs settle AND you submit a fresh `yield` that accounts for their results. Job results auto-deliver as follow-up messages; a result that arrives after your yield supersedes it — your current yield will NOT be accepted as the final report. Decide now:
- Need the results and completely blocked? Use `wait`, then submit a fresh `yield` incorporating them.
- Job no longer needed? Write `proc://<id>/kill` with empty `content`, then re-yield.
- Otherwise, NEVER poll; when each result arrives, submit a fresh `yield` (repeat your report unchanged if the result does not affect it).
{% endif %}
