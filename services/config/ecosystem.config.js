const path = require("path");

// All scripts expect to run from the services/ directory (relative venv, Logs/, etl/ paths)
const cwd = path.join(__dirname, "..");

module.exports = {
    apps: [
      {
        // Usage analytics from the web app. Only needs the standard library, so no venv.
        name: "analytics",
        cwd,
        script: "analytics_service.py",
        interpreter: "python3",
        args: "serve",
        max_memory_restart: "100M",
        restart_delay: 5000
      },
      {
        name: "new-glam-listener",
        cwd,
        script: "new_glam_listener.py",
        interpreter: "venv/bin/python",
        args: "--start_date 2026-01-01",
        env: {
          ENV: "production"
        }
      },
      {
        // One-off backfill: set --start_date (and optionally --end_date / --glams <names...> / --workers)
        // then start with: pm2 start config/ecosystem.config.js --only fill-gaps
        name: "fill-gaps",
        cwd,
        script: "fill_gaps.py",
        interpreter: "venv/bin/python",
        args: "--start_date 2026-01-01 --glams [name]",
        autorestart: false,
        env: {
          ENV: "production"
        }
      },
      {
        // Loads yesterday's mediacounts for all active glams. Note: pm2 also runs it once immediately on start.
        name: "daily",
        cwd,
        script: "daily.py",
        interpreter: "venv/bin/python",
        cron_restart: "0 4 * * *",
        autorestart: false,
        env: {
          ENV: "production"
        }
      }
    ]
  };
