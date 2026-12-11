const express = require("express");
const { exec, execFile, execSync } = require("child_process");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 1234;

const loadScEnv = () => {
  try {
    for (const line of fs.readFileSync("/etc/sc-1forcr.env", "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['\"]|['\"]$/g, "");
    }
  } catch (_error) {}
};

loadScEnv();

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

const scDatabase = () => {
  const candidates = [
    process.env.POTATO_DB,
    process.env.DB_PATH,
    "/etc/sc-1forcr/sc-1forcr.db",
    "/etc/sc-1forcr/database.db",
    "/usr/sbin/potatonc/potato.db",
    "/root/tunnel-sync/tunnel.db",
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file));
};

const countScDatabaseUsers = (callback) => {
  const database = scDatabase();
  if (!database) return callback(null);

  // Samakan perhitungan dengan dashboard/menu SC 1FORCR:
  // hanya akun berstatus AKTIF dan belum expired yang dihitung.
  const activeWhere = `
    UPPER(TRIM(COALESCE(status, ''))) = 'AKTIF'
    AND (
      TRIM(COALESCE(date_exp, '')) = ''
      OR (
        CASE
          WHEN LENGTH(TRIM(COALESCE(date_exp, ''))) <= 10
            THEN datetime(date(TRIM(date_exp)), '+1 day')
          ELSE datetime(REPLACE(TRIM(date_exp), 'T', ' '))
        END
      ) > datetime('now', 'localtime')
    )
  `;

  const sql = `SELECT
    (SELECT COUNT(*) FROM account_sshs WHERE ${activeWhere}) AS ssh,
    (SELECT COUNT(*) FROM account_vmesses WHERE ${activeWhere}) AS vmess,
    (SELECT COUNT(*) FROM account_vlesses WHERE ${activeWhere}) AS vless,
    (SELECT COUNT(*) FROM account_trojans WHERE ${activeWhere}) AS trojan;`;

  execFile("sqlite3", ["-json", database, sql], { timeout: 5000 }, (error, stdout) => {
    if (error) return callback(null);
    try {
      const row = JSON.parse(stdout)[0];
      callback({
        ssh: Number(row.ssh) || 0,
        vmess: Number(row.vmess) || 0,
        vless: Number(row.vless) || 0,
        trojan: Number(row.trojan) || 0,
      });
    } catch (_error) {
      callback(null);
    }
  });
};

// A4N menyimpan akun lama/expired di file yang sama dengan akun aktif.
// Karena itu jangan menghitung jumlah baris saja: menu A4N hanya menampilkan
// akun yang belum expired dan setiap username hanya boleh dihitung sekali.
const isActiveA4nLine = (line, expiryIndex = 2) => {
  if (!line || line.startsWith("#")) return false;
  const fields = line.split("|").map((field) => field.trim());
  const username = expiryIndex === 3 ? fields[1] : fields[0];
  if (!username || username.toLowerCase().startsWith("trial")) return false;

  // users.db: expiry index 2. xray-users.db: protocol|username|secret|expiry,
  // sehingga expiry berada di index 3.
  const expiryText = fields[expiryIndex] || "";
  const expiryMatch = expiryText.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/) ||
    expiryText.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (expiryMatch) {
    const [, a, b, c] = expiryMatch;
    const expiry = expiryMatch[1].length === 4
      ? new Date(`${a}-${b}-${c}T23:59:59`)
      : new Date(`${c}-${b}-${a}T23:59:59`);
    if (!Number.isNaN(expiry.valueOf()) && expiry < new Date()) return false;
  }
  return true;
};

const countA4nFile = (file, protocol) => {
  try {
    const seen = new Set();
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const fields = line.split("|").map((field) => field.trim());
      // users.db memiliki minimal username|password|expiry. File Xray cukup
      // berisi protocol|username, sehingga validasinya dibedakan.
      const expiryIndex = protocol ? 3 : 2;
      if (fields.length <= expiryIndex) continue;
      const lowerFields = fields.map((field) => field.toLowerCase());
      // Format resmi A4N: protocol|username|secret|expiry|... untuk Xray.
      if (protocol && lowerFields[0] !== protocol.toLowerCase()) continue;
      if (!isActiveA4nLine(line, expiryIndex)) continue;
      const username = protocol ? fields[1] : fields[0];
      // Menu A4N menampilkan akun trial pada kategori Xray selama belum expiry.
      // Filter trial hanya berlaku untuk akun SSH.
      if (username && (protocol || !username.toLowerCase().startsWith("trial"))) seen.add(username);
    }
    return seen.size;
  } catch (_error) {
    return 0;
  }
};

const countA4nSshLikeMenu = () => {
  try {
    // Menu menghitung hanya akun yang linux user-nya ada dan tidak locked.
    const users = fs.readFileSync("/etc/a4nstore-tunnel/users.db", "utf8").split(/\r?\n/);
    let count = 0;
    for (const line of users) {
      const fields = line.split("|").map((field) => field.trim());
      const username = fields[0];
      if (!username || username.toLowerCase().startsWith("trial") || !isActiveA4nLine(line)) continue;
      try {
        const status = execSync(`passwd -S -- ${JSON.stringify(username)}`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        if (!/^\S+\s+(L|LK)\b/m.test(status)) count++;
      } catch (_error) {}
    }
    return count;
  } catch (_error) {
    return countA4nFile("/etc/a4nstore-tunnel/users.db");
  }
};

const countDatabaseUsers = () => ({
  ssh: countA4nSshLikeMenu(),
  vmess: countA4nFile("/etc/a4nstore-tunnel/xray-users.db", "vmess"),
  vless: countA4nFile("/etc/a4nstore-tunnel/xray-users.db", "vless"),
  trojan: countA4nFile("/etc/a4nstore-tunnel/xray-users.db", "trojan"),
});

const hasA4nstore = () => fs.existsSync("/etc/a4nstore-tunnel/users.db") || fs.existsSync("/etc/a4nstore-tunnel/xray-users.db");

const countLines = (file, predicate) => {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(predicate).length;
  } catch (_error) {
    return 0;
  }
};

const parsePotatoOutput = (stdout) => {
  const clean = stdout.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
  const lines = clean.split(/\r?\n/);
  const extractNumber = (line) => {
    const match = line?.match(/:\s*(\d+)\s*ACCOUNT/i);
    return match ? parseInt(match[1], 10) : 0;
  };
  return {
    ssh: extractNumber(lines.find((line) => /SSH/i.test(line) && /ACCOUNT/i.test(line))),
    vmess: extractNumber(lines.find((line) => /VMESS/i.test(line) && /ACCOUNT/i.test(line))),
    vless: extractNumber(lines.find((line) => /VLESS/i.test(line) && /ACCOUNT/i.test(line))),
    trojan: extractNumber(lines.find((line) => /TROJAN/i.test(line) && /ACCOUNT/i.test(line))),
  };
};

const sendCounts = (res, counts, source) => res.json({
  ...counts,
  total: counts.ssh + counts.vmess + counts.vless + counts.trojan,
  source,
});

app.get("/totaluser", (_req, res) => {
  exec("command -v desain >/dev/null 2>&1 && timeout 60s desain p0t4t0", { timeout: 65000 }, (error, stdout) => {
    const potatoCounts = !error && stdout.trim() ? parsePotatoOutput(stdout) : null;
    if (potatoCounts && Object.values(potatoCounts).some((value) => value > 0)) {
      return sendCounts(res, potatoCounts, "p0t4t0");
    }

    countScDatabaseUsers((scCounts) => {
      if (scCounts) return sendCounts(res, scCounts, "1forcr");
      if (hasA4nstore()) return sendCounts(res, countDatabaseUsers(), "a4nstore");

      const python = [
      "import json",
      "from pathlib import Path",
      "def rows(path, protocol=None):",
      "    try: lines = Path(path).read_text().splitlines()",
      "    except Exception: return 0",
      "    total = 0",
      "    for line in lines:",
      "        f = line.split('|')",
      "        if protocol is None:",
      "            ok = len(f) >= 3 and f[0] and not f[0].lower().startswith('trial')",
      "        else:",
      "            ok = len(f) >= 2 and f[0] == protocol and f[1] and not f[1].lower().startswith('trial')",
      "        total += int(bool(ok))",
      "    return total",
      "d = {'ssh': rows('/etc/a4nstore-tunnel/users.db'), 'vmess': rows('/etc/a4nstore-tunnel/xray-users.db', 'vmess'), 'vless': rows('/etc/a4nstore-tunnel/xray-users.db', 'vless'), 'trojan': rows('/etc/a4nstore-tunnel/xray-users.db', 'trojan')}",
      "print(json.dumps(d))",
    ].join("\\n");

    execFile("python3", ["-c", python], { timeout: 5000 }, (pythonError, stdout) => {
      if (pythonError) return sendCounts(res, countDatabaseUsers(), "database");
      try {
        return sendCounts(res, JSON.parse(stdout), "database-python");
      } catch (_error) {
        return sendCounts(res, countDatabaseUsers(), "database");
      }
    });
    });
  });
});

app.listen(PORT, () => {
  console.log(`Server berjalan di port ${PORT}`);
});
