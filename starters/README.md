# Starter sets

The example config in `config.example/` is set up for software, hardware, and quantum roles. Each folder here is the same thing for another field: tracks with title keywords, a watchlist of companies whose job boards were checked, and a resume structure per track.

| Starter | Tracks |
|---|---|
| `life-sciences` | Lab research, computational biology, process and quality |
| `data-statistics` | Data science and analytics, statistics and quantitative research, data engineering |
| `environmental` | Environmental science, climate and energy, geospatial and data |

Use one when you set up your copy:

```sh
pnpm run pipeline init --starter life-sciences
```

That copies the starter's `tracks.yaml` and `watchlist.yaml` into `config/` and its `templates-tracks.yaml` to `profile/templates/tracks.yaml`, in place of the defaults; everything else comes from the examples as usual. Like the rest of `init`, it never overwrites a file you already have.

These are starting points written without knowing you. Rename, split, or merge the tracks, add the keywords your field's job titles use, and replace the watchlist with companies you'd want to work for. A posting on a site the pipeline can't poll (Workday, university and government job sites) can be added by hand with `pnpm run pipeline add --file <pasted posting>`.
