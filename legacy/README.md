# legacy/

`scrabble/` is the pre-framework Scrabble app, as it was when zach.se/scrabble moved to the
`zach-games` build (synced into `static/scrabble/` from the games repo). It is not published.

It is kept because the legacy worker (`workers/scrabble-push`) builds from it, and that worker
stays deployed while rooms move to the new worker (each room is copied on first use, then
frozen and deleted after 30 days). The tests in `tests/scrabble` and the games repo's migration
tests read it too. Delete both once the legacy worker is retired.
