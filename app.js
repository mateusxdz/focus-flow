// FocusFlow — Modern Anti-Procrastination Task System + Supabase Auth & Cloud Sync

const SUPABASE_URL = "https://coerhvmmfifmecqlwros.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_t4sEVMZH9pQnsAC715-bmA_uWkarbxW";
const SUPABASE_TABLE = "focusflow_state";

let supabaseClient = null;
let currentUser = null;
let cloudSyncTimeout = null;

let appState = {
  meta: { lastResetDate: "2026-11-27", nextId: 216, dailyWipLimit: 4 },
  dailies: [],
  tasks: [],
  workTasks: []
};

let networkInfo = {
  urls: []
};

let currentContext = "personal"; // 'personal' or 'work'
let activeColumn = "today";
let activeFilter = "all";
let unstuckCandidateId = null;
let timerInterval = null;
let timerSeconds = 120;

const ENERGY_LABELS = {
  quick: { text: "Rápida (< 5 min)", cls: "badge-energy-quick" },
  low: { text: "Baixa Energia", cls: "badge-energy-low" },
  medium: { text: "Energia Média", cls: "badge-energy-medium" },
  high: { text: "Foco Alto", cls: "badge-energy-high" }
};

const COL_ACTION_LABELS = {
  today: "Nova em Hoje",
  next: "Nova no Backlog",
  scheduled: "Nova Agendada",
  ideas: "Nova na Incubadora",
  done: "Nova Tarefa"
};

const CHECK_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
const EDIT_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path></svg>`;

function generateSmartMicroStep(title) {
  const t = (title || "").trim().toLowerCase();
  if (!t) return "Separar ou abrir apenas o primeiro item necessário por 2 minutos";

  if (/^(agendar|marcar|ligar|consultar|médico|dentista|psicólogo|otorrino|exame)/.test(t)) {
    return "Abrir o WhatsApp/app da clínica ou convênio e enviar 1 mensagem pedindo horário";
  }
  if (/^(comprar|encomendar|pedir)/.test(t)) {
    return "Abrir o app de compras, pesquisar o item e favoritar 2 opções";
  }
  if (/^(limpar|varrer|lavar|arrumar|organizar|faxina)/.test(t)) {
    return "Pegar o pano/vassoura e limpar apenas a primeira superfície por 3 minutos";
  }
  if (/^(criar|desenvolver|programar|codar|bot|app|ia|sistema|corrigir)/.test(t)) {
    return "Abrir o editor ou bloco de notas e escrever em 3 tópicos o menor passo inicial";
  }
  if (/^(estudar|curso|aula|ler|tcc|apresentação|relatório)/.test(t)) {
    return "Abrir o material na tela e revisar apenas a primeira página ou assistir 5 minutos";
  }
  if (/^(pagar|boleto|conta|pix|financeiro)/.test(t)) {
    return "Abrir o aplicativo do banco e localizar o valor/código da conta";
  }
  if (/^(ir |mercado|farmácia|academia)/.test(t)) {
    return "Anotar os itens principais no celular e deixar a chave/sacola separada";
  }
  return `Preparar apenas o primeiro item físico para "${title.trim()}" por 2 minutos`;
}

function inferEnergy(title) {
  const t = (title || "").trim().toLowerCase();
  if (/agendar|marcar|ligar|médico|exame|vacina|unimed|otorrino|psicólogo|comprar|mercado|descongelar/.test(t)) {
    return "quick";
  }
  if (/limpar|varrer|lavar|quarto|cozinha|geladeira|casa/.test(t)) {
    return "low";
  }
  if (/tcc|relatório|estudar|curso|aula|criar|ia|app/.test(t)) {
    return "high";
  }
  return "medium";
}

function initSupabaseClient() {
  if (!supabaseClient && window.supabase) {
    supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true
      }
    });
  }
  return supabaseClient;
}

function setCloudStatusUI(status, label) {
  const dot = document.getElementById("cloudDot");
  const txt = document.getElementById("cloudStatusText");
  if (dot) dot.className = `cloud-dot ${status}`;
  if (txt) txt.textContent = label;
}

function setAppLockedState(isLocked, message = "") {
  const gate = document.getElementById("authGateScreen");
  const shell = document.getElementById("privateAppShell");
  const msgEl = document.getElementById("gateStatusMsg");
  if (msgEl) msgEl.textContent = message;

  if (isLocked) {
    if (gate) gate.classList.remove("hidden");
    if (shell) shell.classList.add("hidden");
  } else {
    if (gate) gate.classList.add("hidden");
    if (shell) shell.classList.remove("hidden");
  }
}

async function fetchSeedDataFromTasksJson() {
  // 1. Try local Python server /api/state first
  try {
    const res = await fetch("/api/state");
    if (res.ok) {
      const data = await res.json();
      if (data && data.state && Array.isArray(data.state.tasks)) {
        if (data.network) networkInfo = data.network;
        return data.state;
      }
    }
  } catch (e) {}

  // 2. Try static tasks.json file (works on GitHub Pages and static servers!)
  try {
    const res = await fetch("./tasks.json?t=" + Date.now());
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.tasks)) {
        return data;
      }
    }
  } catch (e) {}

  // 3. Fallback to localStorage if present
  try {
    const saved = localStorage.getItem("focusflow_state");
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && Array.isArray(parsed.tasks)) return parsed;
    }
  } catch (e) {}

  return null;
}

async function loadState() {
  if (!currentUser) return;
  const sb = initSupabaseClient();
  setCloudStatusUI("syncing", "Sincronizando...");

  try {
    const { data: rows, error } = await sb
      .from(SUPABASE_TABLE)
      .select("data, updated_at")
      .eq("user_id", currentUser.id)
      .limit(1);

    if (error) throw error;

    if (rows && rows.length > 0 && rows[0].data && Array.isArray(rows[0].data.tasks)) {
      appState = rows[0].data;
      localStorage.setItem("focusflow_state", JSON.stringify(appState));
      setCloudStatusUI("synced", "Salvo na Nuvem");
    } else {
      // First time logging into Supabase: seed with current tasks.json so zero data is lost!
      const seed = await fetchSeedDataFromTasksJson();
      if (seed) {
        appState = seed;
      }
      appState.updatedAt = Date.now();
      localStorage.setItem("focusflow_state", JSON.stringify(appState));
      await pushStateToCloud();
    }
  } catch (err) {
    console.warn("Fallback para dados locais/tasks.json:", err);
    setCloudStatusUI("error", "Erro Nuvem");
    const seed = await fetchSeedDataFromTasksJson();
    if (seed) appState = seed;
  }

  normalizeAndMigrateState();
  renderAll();
}

async function pushStateToCloud() {
  const sb = initSupabaseClient();
  if (!sb || !currentUser) return;

  try {
    setCloudStatusUI("syncing", "Salvando...");
    const { error } = await sb
      .from(SUPABASE_TABLE)
      .upsert({
        user_id: currentUser.id,
        data: appState,
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });

    if (error) throw error;
    setCloudStatusUI("synced", "Salvo na Nuvem");
  } catch (err) {
    console.warn("Erro ao salvar no Supabase:", err);
    setCloudStatusUI("error", "Erro Nuvem");
  }
}

function scheduleCloudSync() {
  if (!currentUser) return;
  setCloudStatusUI("syncing", "Salvando...");
  clearTimeout(cloudSyncTimeout);
  cloudSyncTimeout = setTimeout(() => {
    pushStateToCloud();
  }, 500);
}

async function saveState() {
  appState.updatedAt = Date.now();
  localStorage.setItem("focusflow_state", JSON.stringify(appState));
  renderAll();
  scheduleCloudSync();

  // Also keep local tasks.json updated if running via local Python server.py
  if (window.location.hostname === "localhost" || window.location.hostname.startsWith("192.168.")) {
    try {
      await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: appState })
      });
    } catch (err) {}
  }
}

// Logical date with 02:00 AM rollover (before 02:00 AM still counts as previous day)
function getLogicalDateObj() {
  return new Date(Date.now() - 2 * 60 * 60 * 1000);
}

function getLogicalDateStr() {
  const d = getLogicalDateObj();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function updateHeaderDateLabel() {
  const labelEl = document.getElementById("currentDateLabel");
  if (!labelEl) return;
  const d = getLogicalDateObj();
  const weekdays = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
  const months = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
  labelEl.textContent = `${weekdays[d.getDay()]}, ${d.getDate()} de ${months[d.getMonth()]}`;
}

// Daily rollover at 02:00 AM + migrate old 'inbox' tasks + promote scheduled tasks due today
function normalizeAndMigrateState() {
  const todayStr = getLogicalDateStr();
  let changed = false;

  if (!appState.meta) {
    appState.meta = { lastResetDate: todayStr, nextId: 200 };
  }
  if (!Array.isArray(appState.workTasks)) {
    appState.workTasks = [];
  }

  // If the logical day has changed (after 02:00 AM):
  if (appState.meta.lastResetDate !== todayStr) {
    // 1. Reset all Daily Habits
    (appState.dailies || []).forEach(d => {
      d.done = false;
      d.completedCount = 0;
    });

    // 2. Archive completed tasks from previous days so they leave 'Hoje' and only appear in 'Concluídas'
    (appState.tasks || []).forEach(t => {
      if (t.done) {
        t.archived = true;
      } else if (t.completedCount > 0) {
        t.completedCount = 0;
      }
    });

    appState.meta.lastResetDate = todayStr;
    changed = true;
  }

  (appState.tasks || []).forEach(t => {
    if (t.column === "inbox") {
      t.column = "next";
      changed = true;
    }
    if (t.column === "scheduled" && t.dueDate && t.dueDate <= todayStr && !t.done) {
      t.column = "today";
      t.dueDate = null;
      changed = true;
    }
    if (t.column !== "scheduled" && t.dueDate) {
      t.dueDate = null;
      changed = true;
    }
  });

  updateHeaderDateLabel();
  if (changed) saveState();
}

function matchesFilter(task) {
  if (activeFilter === "all") return true;
  return (task.energy || "medium") === activeFilter;
}

function renderAll() {
  renderDailies();
  renderColumns();
  renderTodayProgress();
  renderWorkSection();
  renderWifiUrls();
}

function formatDateBR(dateStr) {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function formatShortDateBR(dateStr) {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}`;
}

function getPreviousLogicalDateStr(todayStr) {
  const [y, m, d] = todayStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0);
  dt.setDate(dt.getDate() - 1);
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function switchAppContext(ctx) {
  currentContext = ctx;
  const isWork = ctx === "work";
  document.body.classList.toggle("work-mode-active", isWork);

  document.getElementById("btnCtxPersonal").classList.toggle("active", !isWork);
  document.getElementById("btnCtxWork").classList.toggle("active", isWork);

  // Isolate visual elements completely
  const bottomNav = document.getElementById("bottomNav");
  const btnUnstuck = document.getElementById("btnUnstuck");
  const fabLabel = document.getElementById("fabAddLabel");

  if (isWork) {
    if (bottomNav) bottomNav.classList.add("hidden");
    if (btnUnstuck) btnUnstuck.classList.add("hidden");
    document.querySelectorAll(".board-col").forEach(col => {
      col.classList.toggle("active-col", col.dataset.col === "work");
    });
    if (fabLabel) fabLabel.textContent = "Nova no Trabalho";
  } else {
    if (bottomNav) bottomNav.classList.remove("hidden");
    if (btnUnstuck) btnUnstuck.classList.remove("hidden");
    switchColumnTab(activeColumn || "today");
  }

  const ws = document.getElementById("workspace");
  if (ws) ws.scrollTop = 0;
}

function renderWorkSection() {
  if (!Array.isArray(appState.workTasks)) appState.workTasks = [];
  const todayStr = getLogicalDateStr();
  const yesterdayStr = getPreviousLogicalDateStr(todayStr);

  const openListEl = document.getElementById("list-work-open");
  const resolvedListEl = document.getElementById("list-work-resolved");
  const badgeOpen = document.getElementById("badge-work-open");
  const badgeResolved = document.getElementById("badge-work-resolved");
  const navBadge = document.getElementById("workNavBadge");

  const openTasks = appState.workTasks.filter(t => !t.done);
  const resolvedTasks = appState.workTasks
    .filter(t => t.done)
    .sort((a, b) => (b.resolvedAt || "").localeCompare(a.resolvedAt || ""));

  if (badgeOpen) badgeOpen.textContent = openTasks.length;
  if (badgeResolved) badgeResolved.textContent = resolvedTasks.length;
  if (navBadge) navBadge.textContent = openTasks.length;

  // 1. Daily Standup Cheat-Sheet
  const standupYesterdayList = document.getElementById("standupYesterdayList");
  const standupTodayList = document.getElementById("standupTodayList");
  const standupYesterdayLabel = document.getElementById("standupYesterdayLabel");

  // Find tasks resolved yesterday (or if none yesterday, on the most recent resolved date before today, plus today's resolved)
  let dailyReportDate = yesterdayStr;
  const resolvedYesterday = resolvedTasks.filter(t => t.resolvedAt === yesterdayStr);
  const resolvedToday = resolvedTasks.filter(t => t.resolvedAt === todayStr);

  let tasksForYesterdayStandup = [...resolvedYesterday];
  if (tasksForYesterdayStandup.length === 0) {
    // Fallback to last working day with resolved tasks before today (great for Monday dailies!)
    const lastBeforeToday = resolvedTasks.find(t => t.resolvedAt && t.resolvedAt < todayStr);
    if (lastBeforeToday) {
      dailyReportDate = lastBeforeToday.resolvedAt;
      tasksForYesterdayStandup = resolvedTasks.filter(t => t.resolvedAt === dailyReportDate);
    }
  }

  if (standupYesterdayLabel) {
    standupYesterdayLabel.textContent = dailyReportDate === yesterdayStr
      ? `Resolvidas Ontem (${formatShortDateBR(yesterdayStr)})`
      : `Resolvidas em ${formatShortDateBR(dailyReportDate)}`;
  }

  if (standupYesterdayList) {
    const combinedResolvedForDaily = [
      ...tasksForYesterdayStandup,
      ...resolvedToday.map(t => ({ ...t, _resolvedTodayFlag: true }))
    ];
    if (combinedResolvedForDaily.length === 0) {
      standupYesterdayList.innerHTML = `<li class="standup-empty">Nenhuma tarefa marcada como resolvida no dia anterior.</li>`;
    } else {
      standupYesterdayList.innerHTML = combinedResolvedForDaily
        .map(t => `
          <li>
            <span>✓ ${escapeHtml(t.title)}</span>
            <span class="badge ${t._resolvedTodayFlag ? "badge-work-created" : "badge-work-resolved"}">
              ${t._resolvedTodayFlag ? "Hoje" : formatShortDateBR(t.resolvedAt)}
            </span>
          </li>
        `)
        .join("");
    }
  }

  if (standupTodayList) {
    if (openTasks.length === 0) {
      standupTodayList.innerHTML = `<li class="standup-empty">Nenhuma tarefa em aberto para hoje.</li>`;
    } else {
      standupTodayList.innerHTML = openTasks
        .map(t => `
          <li>
            <span>• ${escapeHtml(t.title)}</span>
            <span class="badge badge-work-created">Ins. ${formatShortDateBR(t.createdAt)}</span>
          </li>
        `)
        .join("");
    }
  }

  // 2. Render Open Work Tasks
  if (openListEl) {
    openListEl.innerHTML = "";
    if (openTasks.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-col";
      empty.textContent = "Nenhuma tarefa de trabalho em aberto. Use o botão + para adicionar.";
      openListEl.appendChild(empty);
    } else {
      openTasks.forEach(task => {
        openListEl.appendChild(createWorkTaskCard(task, todayStr, yesterdayStr));
      });
    }
  }

  // 3. Render Resolved Work Tasks
  if (resolvedListEl) {
    resolvedListEl.innerHTML = "";
    if (resolvedTasks.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-col";
      empty.textContent = "Nenhuma tarefa resolvida registrada ainda.";
      resolvedListEl.appendChild(empty);
    } else {
      resolvedTasks.forEach(task => {
        resolvedListEl.appendChild(createWorkTaskCard(task, todayStr, yesterdayStr));
      });
    }
  }
}

function createWorkTaskCard(task, todayStr, yesterdayStr) {
  const card = document.createElement("div");
  card.className = `task-card ${task.done ? "done-card" : ""}`;

  const createdLabel = task.createdAt === todayStr
    ? "Hoje (" + formatShortDateBR(task.createdAt) + ")"
    : (task.createdAt === yesterdayStr ? "Ontem (" + formatShortDateBR(task.createdAt) + ")" : formatDateBR(task.createdAt));

  let resolvedBadgeHtml = "";
  if (task.done && task.resolvedAt) {
    const resLabel = task.resolvedAt === todayStr
      ? "Hoje (" + formatShortDateBR(task.resolvedAt) + ")"
      : (task.resolvedAt === yesterdayStr ? "Ontem (" + formatShortDateBR(task.resolvedAt) + ")" : formatDateBR(task.resolvedAt));
    resolvedBadgeHtml = `<span class="badge badge-work-resolved">Resolvida em: ${resLabel}</span>`;
    if (task.resolvedAt === yesterdayStr) {
      resolvedBadgeHtml += `<span class="badge badge-work-daily-tag">Relatar na Daily</span>`;
    }
  }

  card.innerHTML = `
    <div class="card-top">
      <div class="card-title-row">
        <div class="check-circle work-checkbox ${task.done ? "checked" : ""}" title="${task.done ? "Reabrir tarefa" : "Marcar como resolvida hoje"}">${CHECK_SVG}</div>
        <div>
          <span class="task-title">${escapeHtml(task.title)}</span>
        </div>
      </div>
      <button class="btn-card-edit" title="Editar datas ou tarefa">${EDIT_SVG}</button>
    </div>

    <div class="card-meta-row">
      <div class="badges-group">
        <span class="badge badge-work-created">Inserida em: ${createdLabel}</span>
        ${resolvedBadgeHtml}
      </div>
    </div>
  `;

  card.querySelector(".work-checkbox").addEventListener("click", (e) => {
    e.stopPropagation();
    task.done = !task.done;
    if (task.done) {
      task.resolvedAt = getLogicalDateStr();
      showToast(`Resolvida em ${formatShortDateBR(task.resolvedAt)}`);
    } else {
      task.resolvedAt = null;
      showToast("Tarefa reaberta");
    }
    saveState();
  });

  card.querySelector(".btn-card-edit").addEventListener("click", (e) => {
    e.stopPropagation();
    openWorkModal(task);
  });

  return card;
}

function openWorkModal(task = null) {
  const modal = document.getElementById("workTaskModal");
  const titleEl = document.getElementById("workModalTitle");
  const btnDelete = document.getElementById("btnDeleteWorkTask");
  btnDelete.classList.remove("confirming");
  btnDelete.textContent = "Excluir";
  clearTimeout(btnDelete._confirmTimer);

  const todayStr = getLogicalDateStr();

  if (task) {
    titleEl.textContent = "Editar Tarefa do Trabalho";
    document.getElementById("editWorkId").value = task.id;
    document.getElementById("editWorkTitle").value = task.title;
    document.getElementById("editWorkCreatedAt").value = task.createdAt || todayStr;
    document.getElementById("editWorkResolvedAt").value = task.resolvedAt || "";
    btnDelete.style.display = "inline-block";
  } else {
    titleEl.textContent = "Nova Tarefa do Trabalho";
    document.getElementById("editWorkId").value = "";
    document.getElementById("editWorkTitle").value = "";
    document.getElementById("editWorkCreatedAt").value = todayStr;
    document.getElementById("editWorkResolvedAt").value = "";
    btnDelete.style.display = "none";
  }

  modal.classList.remove("hidden");
  if (!task) {
    setTimeout(() => {
      document.getElementById("editWorkTitle").focus();
    }, 60);
  }
}

function setupWorkModal() {
  const modal = document.getElementById("workTaskModal");
  const form = document.getElementById("workTaskForm");
  const btnDelete = document.getElementById("btnDeleteWorkTask");

  const close = () => modal.classList.add("hidden");
  document.getElementById("btnCloseWorkModal").addEventListener("click", close);
  document.getElementById("btnCancelWorkModal").addEventListener("click", close);

  document.getElementById("btnCtxPersonal").addEventListener("click", () => switchAppContext("personal"));
  document.getElementById("btnCtxWork").addEventListener("click", () => switchAppContext("work"));

  btnDelete.addEventListener("click", () => {
    if (!btnDelete.classList.contains("confirming")) {
      btnDelete.classList.add("confirming");
      btnDelete.textContent = "Confirmar Exclusão?";
      clearTimeout(btnDelete._confirmTimer);
      btnDelete._confirmTimer = setTimeout(() => {
        btnDelete.classList.remove("confirming");
        btnDelete.textContent = "Excluir";
      }, 3500);
      return;
    }

    const id = Number(document.getElementById("editWorkId").value);
    appState.workTasks = (appState.workTasks || []).filter(t => t.id !== id);
    btnDelete.classList.remove("confirming");
    btnDelete.textContent = "Excluir";
    close();
    saveState();
    showToast("Tarefa de trabalho excluída");
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const idVal = document.getElementById("editWorkId").value;
    const titleVal = document.getElementById("editWorkTitle").value.trim();
    const createdVal = document.getElementById("editWorkCreatedAt").value || getLogicalDateStr();
    const resolvedVal = document.getElementById("editWorkResolvedAt").value || null;

    if (!Array.isArray(appState.workTasks)) appState.workTasks = [];

    if (idVal) {
      const numId = Number(idVal);
      const existing = appState.workTasks.find(t => t.id === numId);
      if (existing) {
        existing.title = titleVal;
        existing.createdAt = createdVal;
        existing.resolvedAt = resolvedVal;
        existing.done = !!resolvedVal;
      }
      showToast("Tarefa de trabalho atualizada");
    } else {
      const newId = (appState.meta && appState.meta.nextId) ? appState.meta.nextId++ : Date.now();
      appState.workTasks.unshift({
        id: newId,
        title: titleVal,
        createdAt: createdVal,
        resolvedAt: resolvedVal,
        done: !!resolvedVal
      });
      showToast("Adicionada ao Trabalho");
    }

    close();
    saveState();
  });
}

function renderTodayProgress() {
  const progText = document.getElementById("dailiesProgressText");
  const progFill = document.getElementById("dailiesProgressFill");
  if (!progText || !progFill) return;

  let totalSteps = 0;
  let completedSteps = 0;

  (appState.dailies || []).forEach(d => {
    const { target, completed } = getItemRepState(d);
    totalSteps += target;
    completedSteps += completed;
  });

  (appState.tasks || []).forEach(t => {
    if (t.column === "today" && !t.archived) {
      const { target, completed } = getItemRepState(t);
      totalSteps += target;
      completedSteps += completed;
    }
  });

  const pct = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0;
  progText.textContent = `${completedSteps}/${totalSteps} (${pct}%)`;
  progFill.style.width = `${pct}%`;
}

function getItemRepState(item) {
  const target = Math.max(1, Number(item.targetCount) || 1);
  let completed = typeof item.completedCount === "number"
    ? item.completedCount
    : (item.done ? target : 0);
  if (item.done && completed < target) completed = target;
  if (!item.done && completed >= target) completed = target - 1;
  completed = Math.max(0, Math.min(target, completed));
  return { target, completed };
}

function advanceItemRep(item, targetStep = null) {
  const { target, completed } = getItemRepState(item);
  let nextCount;
  if (targetStep !== null) {
    nextCount = (completed === targetStep) ? targetStep - 1 : targetStep;
  } else {
    nextCount = completed < target ? completed + 1 : 0;
  }
  item.targetCount = target;
  item.completedCount = nextCount;
  item.done = nextCount >= target;
  if (!item.done) {
    item.archived = false;
  }

  if (target > 1) {
    if (item.done) {
      showToast(`Todas as ${target}x concluídas!`);
    } else if (nextCount > 0) {
      showToast(`${nextCount}ª de ${target}x concluída!`);
    }
  }
  saveState();
}

function buildRepStepsHtml(item) {
  const { target, completed } = getItemRepState(item);
  if (target <= 1) return "";
  let pills = "";
  for (let i = 1; i <= target; i++) {
    const isDone = i <= completed;
    const isNext = i === completed + 1;
    const cls = isDone ? "step-done" : (isNext ? "step-next" : "");
    const icon = isDone ? "✓" : "○";
    pills += `<button type="button" class="rep-step-pill ${cls}" data-rep-step="${i}" title="Marcar ${i}ª vez">${icon} ${i}ª vez</button>`;
  }
  return `
    <div class="rep-steps-row">
      ${pills}
      <span class="rep-progress-badge">${completed}/${target}x</span>
    </div>
  `;
}

function renderDailies() {
  const listEl = document.getElementById("dailiesList");

  listEl.innerHTML = "";
  appState.dailies.forEach(d => {
    const item = document.createElement("div");
    item.className = `daily-item ${d.done ? "done" : ""} ${d.highlight ? "highlight-daily" : ""}`;
    item.innerHTML = `
      <div class="daily-left">
        <div class="check-circle ${d.done ? "checked" : ""}">${CHECK_SVG}</div>
        <div>
          <span class="daily-name">${escapeHtml(d.title)}</span>
          ${buildRepStepsHtml(d)}
        </div>
      </div>
      <button type="button" class="btn-card-edit btn-daily-edit" title="Editar hábito">${EDIT_SVG}</button>
    `;
    const editBtn = item.querySelector(".btn-daily-edit");
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openEditModal(d, "daily");
    });
    item.querySelectorAll("[data-rep-step]").forEach(stepBtn => {
      stepBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        advanceItemRep(d, Number(stepBtn.dataset.repStep));
      });
    });
    item.addEventListener("click", () => {
      advanceItemRep(d, null);
    });
    listEl.appendChild(item);
  });
}

function renderColumns() {
  const cols = ["today", "next", "scheduled", "ideas", "done"];

  cols.forEach(col => {
    const container = document.getElementById(`list-${col}`);
    const badge = document.getElementById(`badge-${col}`);
    const navCount = document.getElementById(`nav-count-${col}`);
    if (!container) return;

    const tasksInCol = appState.tasks.filter(t => {
      if (col === "done") return t.done;
      if (col === "today") return t.column === "today" && !t.archived;
      return !t.done && t.column === col;
    });

    tasksInCol.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return (b.isHighlight ? 1 : 0) - (a.isHighlight ? 1 : 0);
    });

    const pendingCount = tasksInCol.filter(t => !t.done).length;
    const countToShow = col === "done" ? tasksInCol.length : pendingCount;
    if (badge) badge.textContent = countToShow;
    if (navCount) navCount.textContent = countToShow;

    const visibleTasks = tasksInCol.filter(matchesFilter);
    container.innerHTML = "";

    if (activeFilter !== "all" && tasksInCol.length > visibleTasks.length) {
      const filterNotice = document.createElement("div");
      filterNotice.className = "empty-col";
      filterNotice.style.padding = "10px";
      filterNotice.style.marginBottom = "6px";
      filterNotice.innerHTML = `Filtro ativo ocultando <strong>${tasksInCol.length - visibleTasks.length}</strong> tarefa(s). <button type="button" class="btn-move-chip move-today" data-clear-filter="1" style="margin-left:6px;">Mostrar Todas</button>`;
      filterNotice.querySelector("[data-clear-filter]").addEventListener("click", () => {
        activeFilter = "all";
        document.querySelectorAll(".filter-pill").forEach(p => p.classList.toggle("active", p.dataset.filter === "all"));
        renderColumns();
      });
      container.appendChild(filterNotice);
    }

    if (visibleTasks.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-col";
      empty.textContent = "Nenhuma tarefa nesta lista.";
      container.appendChild(empty);
      return;
    }

    visibleTasks.forEach(task => {
      container.appendChild(createTaskCard(task, col));
    });
  });
}

function createTaskCard(task, col) {
  const card = document.createElement("div");
  card.className = `task-card ${task.isHighlight ? "highlight-card" : ""} ${task.done ? "done-card" : ""}`;
  card.dataset.id = task.id;

  const energyInfo = ENERGY_LABELS[task.energy] || ENERGY_LABELS.medium;

  let moveButtonsHtml = "";
  if (!task.done) {
    if (col !== "today") {
      moveButtonsHtml += `<button class="btn-move-chip move-today" data-action="move-today" title="Mover para Hoje">Mover p/ Hoje</button>`;
    }
    if (col === "today") {
      moveButtonsHtml += `<button class="btn-move-chip" data-action="move-next" title="Devolver para o Backlog">Backlog</button>`;
    }
    if (col === "ideas") {
      moveButtonsHtml += `<button class="btn-move-chip" data-action="move-next" title="Enviar para o Backlog">Backlog</button>`;
    }
  }

  let dueBadgeHtml = "";
  if (task.column === "scheduled" && task.dueDate) {
    const isTodayOrPast = task.dueDate <= getLogicalDateStr();
    const formatted = task.dueDate.split("-").reverse().slice(0, 2).join("/");
    dueBadgeHtml = `<span class="badge badge-due ${isTodayOrPast ? "" : "future"}">${formatted}${isTodayOrPast ? " • Hoje" : ""}</span>`;
  }

  card.innerHTML = `
    <div class="card-top">
      <div class="card-title-row">
        <div class="check-circle task-checkbox ${task.done ? "checked" : ""}" title="Concluir tarefa">${CHECK_SVG}</div>
        <div>
          <span class="task-title">${escapeHtml(task.title)}</span>
          ${buildRepStepsHtml(task)}
        </div>
      </div>
      <button class="btn-card-edit" data-action="edit" title="Editar tarefa">${EDIT_SVG}</button>
    </div>

    <div class="card-meta-row">
      <div class="badges-group">
        ${task.isHighlight ? `<span class="badge badge-highlight">Destaque</span>` : ""}
        <span class="badge ${energyInfo.cls}">${energyInfo.text}</span>
        ${dueBadgeHtml}
      </div>
      <div class="quick-move-group">
        ${moveButtonsHtml}
      </div>
    </div>
  `;

  const checkbox = card.querySelector(".task-checkbox");
  checkbox.addEventListener("click", (e) => {
    e.stopPropagation();
    advanceItemRep(task, null);
  });

  card.querySelectorAll("[data-rep-step]").forEach(stepBtn => {
    stepBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      advanceItemRep(task, Number(stepBtn.dataset.repStep));
    });
  });

  card.querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const act = btn.dataset.action;
      if (act === "edit") openEditModal(task);
      if (act === "move-today") {
        task.column = "today";
        task.dueDate = null;
        task.done = false;
        saveState();
        showToast("Movida para Hoje");
      }
      if (act === "move-next") {
        task.column = "next";
        task.dueDate = null;
        task.done = false;
        saveState();
        showToast("Movida para o Backlog");
      }
    });
  });

  return card;
}

function switchColumnTab(colName) {
  activeColumn = colName;
  document.querySelectorAll(".board-col").forEach(col => {
    col.classList.toggle("active-col", col.dataset.col === colName);
  });
  document.querySelectorAll(".nav-tab").forEach(tab => {
    tab.classList.toggle("active", tab.dataset.target === colName);
  });
  const fabLabel = document.getElementById("fabAddLabel");
  if (fabLabel) {
    fabLabel.textContent = COL_ACTION_LABELS[colName] || "Nova Tarefa";
  }
  const ws = document.getElementById("workspace");
  if (ws) ws.scrollTop = 0;
}

function showToast(msg) {
  let toast = document.getElementById("focusToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "focusToast";
    toast.className = "toast-banner";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.remove("show");
  }, 2200);
}

// Show date picker ONLY when Lista/Coluna === 'scheduled' ("Agendadas")
function syncDueDateFieldVisibility() {
  const colVal = document.getElementById("editTaskCol").value;
  const wrap = document.getElementById("dueDateFieldWrap");
  const dueInput = document.getElementById("editTaskDueDate");
  if (!wrap) return;
  if (colVal === "scheduled") {
    wrap.classList.remove("hidden");
  } else {
    wrap.classList.add("hidden");
    if (dueInput) dueInput.value = "";
  }
}

function openEditModal(task = null, defaultCol = null) {
  const modal = document.getElementById("taskModal");
  const titleEl = document.getElementById("taskModalTitle");
  const btnDelete = document.getElementById("btnDeleteTask");
  btnDelete.classList.remove("confirming");
  btnDelete.textContent = "Excluir";
  clearTimeout(btnDelete._confirmTimer);

  if (task) {
    const isDaily = defaultCol === "daily" || !task.column;
    titleEl.textContent = isDaily ? "Editar Hábito Diário" : "Editar Tarefa";
    document.getElementById("editTaskId").value = task.id;
    document.getElementById("editTaskTitle").value = task.title;
    document.getElementById("editTaskCol").value = isDaily ? "daily" : task.column;
    document.getElementById("editTaskEnergy").value = task.energy || "quick";
    document.getElementById("editTaskTargetCount").value = String(task.targetCount || 1);
    document.getElementById("editTaskDueDate").value = task.dueDate || "";
    document.getElementById("editTaskHighlight").checked = !!(task.isHighlight || task.highlight);
    btnDelete.style.display = "inline-block";
  } else {
    const rawTarget = defaultCol || activeColumn || "today";
    const targetCol = rawTarget === "done" ? "today" : rawTarget;
    titleEl.textContent = targetCol === "daily"
      ? "Novo Hábito Diário"
      : (COL_ACTION_LABELS[targetCol] || "Nova Tarefa");
    document.getElementById("editTaskId").value = "";
    document.getElementById("editTaskTitle").value = "";
    document.getElementById("editTaskCol").value = targetCol;
    document.getElementById("editTaskEnergy").value = "quick";
    document.getElementById("editTaskTargetCount").value = "1";
    document.getElementById("editTaskDueDate").value = "";
    document.getElementById("editTaskHighlight").checked = false;
    btnDelete.style.display = "none";
  }

  syncDueDateFieldVisibility();
  modal.classList.remove("hidden");

  if (!task) {
    setTimeout(() => {
      document.getElementById("editTaskTitle").focus();
    }, 60);
  }
}

function setupTaskModal() {
  const modal = document.getElementById("taskModal");
  const form = document.getElementById("taskEditForm");

  const close = () => modal.classList.add("hidden");
  document.getElementById("btnCloseTaskModal").addEventListener("click", close);
  document.getElementById("btnCancelTaskModal").addEventListener("click", close);

  const btnFab = document.getElementById("btnFabAdd");
  if (btnFab) {
    btnFab.addEventListener("click", () => {
      if (currentContext === "work") {
        openWorkModal(null);
      } else {
        openEditModal(null, activeColumn);
      }
    });
  }

  const colSelect = document.getElementById("editTaskCol");
  colSelect.addEventListener("change", syncDueDateFieldVisibility);

  const titleInput = document.getElementById("editTaskTitle");
  const energySelect = document.getElementById("editTaskEnergy");

  titleInput.addEventListener("blur", () => {
    const val = titleInput.value.trim();
    if (val && !document.getElementById("editTaskId").value) {
      energySelect.value = inferEnergy(val);
    }
  });

  const btnDelete = document.getElementById("btnDeleteTask");
  btnDelete.addEventListener("click", () => {
    if (!btnDelete.classList.contains("confirming")) {
      btnDelete.classList.add("confirming");
      btnDelete.textContent = "Confirmar Exclusão?";
      clearTimeout(btnDelete._confirmTimer);
      btnDelete._confirmTimer = setTimeout(() => {
        btnDelete.classList.remove("confirming");
        btnDelete.textContent = "Excluir";
      }, 3500);
      return;
    }

    const id = Number(document.getElementById("editTaskId").value);
    appState.tasks = appState.tasks.filter(t => t.id !== id);
    appState.dailies = appState.dailies.filter(d => d.id !== id);
    btnDelete.classList.remove("confirming");
    btnDelete.textContent = "Excluir";
    close();
    saveState();
    showToast("Item excluído");
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const idVal = document.getElementById("editTaskId").value;
    const titleVal = document.getElementById("editTaskTitle").value.trim();
    const colVal = document.getElementById("editTaskCol").value;
    const targetCountVal = Math.max(1, Number(document.getElementById("editTaskTargetCount").value) || 1);
    const dueDateVal = colVal === "scheduled"
      ? (document.getElementById("editTaskDueDate").value || null)
      : null;

    const payload = {
      title: titleVal,
      column: colVal,
      energy: document.getElementById("editTaskEnergy").value,
      targetCount: targetCountVal,
      dueDate: dueDateVal,
      isHighlight: document.getElementById("editTaskHighlight").checked
    };

    if (idVal) {
      const numId = Number(idVal);
      const existingTaskIdx = appState.tasks.findIndex(t => t.id === numId);
      const existingDailyIdx = appState.dailies.findIndex(d => d.id === numId);
      const prevItem = existingDailyIdx !== -1 ? appState.dailies[existingDailyIdx] : appState.tasks[existingTaskIdx];
      const prevCompleted = prevItem ? (prevItem.completedCount || (prevItem.done ? 1 : 0)) : 0;
      const newCompleted = Math.min(targetCountVal, prevCompleted);
      const newDone = newCompleted >= targetCountVal;

      if (payload.column === "daily") {
        const dailyObj = {
          id: numId,
          title: payload.title,
          microStep: payload.microStep,
          energy: payload.energy,
          targetCount: targetCountVal,
          completedCount: newCompleted,
          highlight: payload.isHighlight,
          done: newDone
        };
        if (existingDailyIdx !== -1) {
          appState.dailies[existingDailyIdx] = dailyObj;
        } else {
          appState.dailies.push(dailyObj);
        }
        if (existingTaskIdx !== -1) {
          appState.tasks.splice(existingTaskIdx, 1);
        }
      } else {
        const taskUpdated = {
          ...payload,
          completedCount: newCompleted,
          done: newDone
        };
        if (existingTaskIdx !== -1) {
          Object.assign(appState.tasks[existingTaskIdx], taskUpdated);
        } else {
          appState.tasks.unshift({
            id: numId,
            ...taskUpdated,
            createdAt: "2026-11-25"
          });
        }
        if (existingDailyIdx !== -1) {
          appState.dailies.splice(existingDailyIdx, 1);
        }
      }
      showToast("Alterações salvas");
    } else {
      const newId = (appState.meta && appState.meta.nextId) ? appState.meta.nextId++ : Date.now();
      if (payload.column === "daily") {
        appState.dailies.push({
          id: newId,
          title: payload.title,
          microStep: payload.microStep,
          energy: payload.energy,
          targetCount: targetCountVal,
          completedCount: 0,
          highlight: payload.isHighlight,
          done: false
        });
        switchColumnTab("today");
      } else {
        appState.tasks.unshift({
          id: newId,
          ...payload,
          completedCount: 0,
          done: false,
          createdAt: "2026-11-25"
        });
        switchColumnTab(payload.column);
      }
      showToast("Tarefa criada");
    }

    close();
    saveState();
  });
}

// Sortear (2-Minute Anti-Procrastination Launcher)
function pickUnstuckTask(preferQuick = false) {
  const pendingToday = appState.tasks.filter(t => !t.done && t.column === "today");
  const pendingQuick = appState.tasks.filter(t => !t.done && (t.column === "today" || t.column === "next") && (t.energy === "quick" || t.energy === "low"));

  let candidate = null;
  if (!preferQuick) {
    candidate = pendingToday.find(t => t.isHighlight) || pendingToday[0] || pendingQuick[0];
  } else if (pendingQuick.length > 0) {
    const others = pendingQuick.filter(t => t.id !== unstuckCandidateId);
    const pool = others.length > 0 ? others : pendingQuick;
    candidate = pool[Math.floor(Math.random() * pool.length)];
  }

  if (!candidate) {
    candidate = appState.tasks.find(t => !t.done);
  }

  if (!candidate) return;
  unstuckCandidateId = candidate.id;

  const energyInfo = ENERGY_LABELS[candidate.energy] || ENERGY_LABELS.medium;
  document.getElementById("unstuckTaskMeta").textContent = candidate.isHighlight
    ? `Destaque do Dia • ${energyInfo.text}`
    : energyInfo.text;
  document.getElementById("unstuckTaskTitle").textContent = candidate.title;
}

function setupUnstuckModal() {
  const modal = document.getElementById("unstuckModal");
  const timerEl = document.getElementById("timerDisplay");
  const btnStart = document.getElementById("btnStartTimer");

  function resetTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
    timerSeconds = 120;
    timerEl.textContent = "02:00";
    btnStart.textContent = "Iniciar 2 Minutos";
  }

  document.getElementById("btnUnstuck").addEventListener("click", () => {
    resetTimer();
    pickUnstuckTask(false);
    modal.classList.remove("hidden");
  });

  document.getElementById("btnCloseUnstuckModal").addEventListener("click", () => {
    resetTimer();
    modal.classList.add("hidden");
  });

  document.getElementById("btnShuffleUnstuck").addEventListener("click", () => {
    resetTimer();
    pickUnstuckTask(true);
  });

  btnStart.addEventListener("click", () => {
    if (timerInterval) {
      resetTimer();
      return;
    }
    btnStart.textContent = "Pausar / Reiniciar";
    timerInterval = setInterval(() => {
      timerSeconds--;
      const m = String(Math.floor(timerSeconds / 60)).padStart(2, "0");
      const s = String(timerSeconds % 60).padStart(2, "0");
      timerEl.textContent = `${m}:${s}`;
      if (timerSeconds <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;
        timerEl.textContent = "Inércia Vencida!";
        btnStart.textContent = "+2 Minutos";
      }
    }, 1000);
  });

  document.getElementById("btnCompleteUnstuck").addEventListener("click", () => {
    if (unstuckCandidateId) {
      const task = appState.tasks.find(t => t.id === unstuckCandidateId);
      if (task) {
        const { target } = getItemRepState(task);
        task.completedCount = target;
        task.done = true;
      }
      saveState();
      showToast("Tarefa concluída!");
    }
    resetTimer();
    modal.classList.add("hidden");
  });
}

function renderWifiUrls() {
  const list = document.getElementById("wifiUrlList");
  if (!list) return;
  const urls = (networkInfo && networkInfo.urls && networkInfo.urls.length)
    ? networkInfo.urls
    : [window.location.origin + window.location.pathname];

  list.innerHTML = urls
    .map(u => `<a href="${u}" target="_blank" class="wifi-url-pill">${u}</a>`)
    .join("");
}

function generateTelegramText() {
  const dailies = appState.dailies
    .map(d => `  ${d.done ? "✅" : "⬜"} ${d.title}`)
    .join("\n");

  const todayTasks = appState.tasks
    .filter(t => !t.done && t.column === "today")
    .map(t => `  • ${t.title}`)
    .join("\n");

  const nextTasks = appState.tasks
    .filter(t => !t.done && t.column === "next")
    .map(t => `  • ${t.title}`)
    .join("\n");

  const schedTasks = appState.tasks
    .filter(t => !t.done && t.column === "scheduled")
    .map(t => `  • ${t.title}${t.dueDate ? ` (${t.dueDate.split("-").reverse().slice(0,2).join("/")})` : ""}`)
    .join("\n");

  const ideaTasks = appState.tasks
    .filter(t => !t.done && t.column === "ideas")
    .map(t => `  • ${t.title}`)
    .join("\n");

  return [
    "FocusFlow — Resumo:",
    "",
    "Rotina Diária:",
    dailies || "  (Nenhuma)",
    "",
    "Hoje:",
    todayTasks || "  (Tudo concluído!)",
    "",
    "Backlog:",
    nextTasks || "  (Nenhuma)",
    "",
    "Agendadas:",
    schedTasks || "  (Nenhuma)",
    "",
    "Incubadora:",
    ideaTasks || "  (Nenhuma)"
  ].join("\n");
}

function setupWifiModal() {
  const modal = document.getElementById("wifiModal");
  const txt = document.getElementById("telegramExportText");
  const btnCopy = document.getElementById("btnCopyTelegram");

  document.getElementById("btnWifiModal").addEventListener("click", () => {
    txt.value = generateTelegramText();
    modal.classList.remove("hidden");
  });

  document.getElementById("btnCloseWifiModal").addEventListener("click", () => {
    modal.classList.add("hidden");
  });

  btnCopy.addEventListener("click", () => {
    txt.select();
    navigator.clipboard.writeText(txt.value);
    btnCopy.textContent = "Copiado ✓";
    setTimeout(() => { btnCopy.textContent = "Copiar"; }, 1800);
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setupCloudAuthAndModal() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  const gateForm = document.getElementById("gateAuthForm");
  const cloudModal = document.getElementById("cloudAccountModal");
  const btnCloud = document.getElementById("btnCloudAccount");
  const btnCloseCloud = document.getElementById("btnCloseCloudModal");
  const btnForcePull = document.getElementById("btnForceCloudPull");
  const btnSignOut = document.getElementById("btnSignOutCloud");

  if (gateForm) {
    gateForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const sb = initSupabaseClient();
      if (!sb) return;

      const email = document.getElementById("gateEmailInput").value.trim();
      const password = document.getElementById("gatePasswordInput").value;
      const btn = document.getElementById("btnGateSignIn");

      btn.disabled = true;
      btn.textContent = "Autenticando...";

      try {
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;

        currentUser = data.user;
        const emailEl = document.getElementById("cloudUserEmail");
        if (emailEl) emailEl.textContent = currentUser.email;
        setAppLockedState(false);
        await loadState();
      } catch (err) {
        const msg = err.message === "Invalid login credentials"
          ? "E-mail ou senha inválidos."
          : `Erro: ${err.message}`;
        setAppLockedState(true, msg);
      } finally {
        btn.disabled = false;
        btn.textContent = "Entrar no FocusFlow";
      }
    });
  }

  if (btnCloud && cloudModal) {
    btnCloud.addEventListener("click", () => {
      const emailEl = document.getElementById("cloudUserEmail");
      if (emailEl && currentUser) emailEl.textContent = currentUser.email;
      cloudModal.classList.remove("hidden");
    });
  }

  if (btnCloseCloud && cloudModal) {
    btnCloseCloud.addEventListener("click", () => {
      cloudModal.classList.add("hidden");
    });
  }

  if (btnForcePull) {
    btnForcePull.addEventListener("click", async () => {
      await loadState();
      if (cloudModal) cloudModal.classList.add("hidden");
    });
  }

  if (btnSignOut) {
    btnSignOut.addEventListener("click", async () => {
      const sb = initSupabaseClient();
      if (sb) await sb.auth.signOut();
      currentUser = null;
      localStorage.removeItem("focusflow_state");
      appState = { meta: { lastResetDate: getLogicalDateStr(), nextId: 216 }, dailies: [], tasks: [], workTasks: [] };
      if (cloudModal) cloudModal.classList.add("hidden");
      setAppLockedState(true, "Sessão encerrada. Faça login para acessar.");
    });
  }
}

async function initAuthSession() {
  const sb = initSupabaseClient();
  if (!sb) {
    setAppLockedState(true, "Digite seu e-mail e senha para entrar.");
    return;
  }

  try {
    const { data: { session } } = await sb.auth.getSession();
    if (session && session.user) {
      currentUser = session.user;
      const emailEl = document.getElementById("cloudUserEmail");
      if (emailEl) emailEl.textContent = currentUser.email;
      setAppLockedState(false);
      await loadState();
    } else {
      currentUser = null;
      setAppLockedState(true, "Protegido por autenticação Supabase.");
    }
  } catch (e) {
    setAppLockedState(true, "Digite seu e-mail e senha para entrar.");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".nav-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      switchColumnTab(tab.dataset.target);
    });
  });

  document.getElementById("dailiesToggleHeader").addEventListener("click", (e) => {
    if (e.target.id === "btnAddDaily") return;
    const box = document.getElementById("dailiesBox");
    box.classList.toggle("collapsed");
    document.getElementById("dailiesChevron").textContent = box.classList.contains("collapsed") ? "▸" : "▾";
  });

  document.getElementById("btnAddDaily").addEventListener("click", (e) => {
    e.stopPropagation();
    openEditModal(null, "daily");
  });

  setupTaskModal();
  setupWorkModal();
  setupUnstuckModal();
  setupWifiModal();
  setupCloudAuthAndModal();

  initAuthSession();

  // Check every 60 seconds in case the app stays open across 02:00 AM
  setInterval(() => {
    if (currentUser) normalizeAndMigrateState();
  }, 60000);
});
