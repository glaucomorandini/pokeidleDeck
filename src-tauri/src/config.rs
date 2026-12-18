use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};
use uuid::Uuid;

pub const MAX_ACCOUNTS: usize = 4;

pub const ZOOM_LEVELS: [f64; 9] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    /// Também é o identificador do `WKWebsiteDataStore`: nunca muda, nem ao reordenar.
    pub id: Uuid,
    pub name: String,
    /// Desligada: continua no deck, mas não carrega nada.
    #[serde(default)]
    pub off: bool,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub restock: RestockConfig,
    #[serde(default)]
    pub lives: AccountLives,
    #[serde(default)]
    pub auto_hunt: AutoHuntConfig,
    #[serde(default)]
    pub auto_prey: AutoPreyConfig,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Site {
    Twitch,
    Kick,
}

impl Site {
    pub fn name(self) -> &'static str {
        match self {
            Site::Twitch => "Twitch",
            Site::Kick => "Kick",
        }
    }
}

/// O bônus do PokeIdle que a conta resgata com os pontos do canal (o custo de verdade vem do canal).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reward {
    Xp,
    Capture,
    Lure,
}

/// O que toca numa vaga de live da conta.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "channel")]
pub enum SlotChoice {
    /// A primeira da lista que estiver no ar.
    #[default]
    Auto,
    /// Este canal; fora do ar, a vaga toca a primeira da lista no ar e volta quando ele voltar.
    Channel(String),
    /// Vaga vazia.
    Off,
}

/// As escolhas da conta num site: o que toca em cada vaga e os canais que ela tirou da lista.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveLimit {
    pub chosen: Vec<SlotChoice>,
    pub closed: Vec<String>,
}

impl LiveLimit {
    pub fn choice(&self, slot: usize) -> SlotChoice {
        self.chosen.get(slot).cloned().unwrap_or_default()
    }

    pub fn choices(&self, slots: usize) -> Vec<SlotChoice> {
        (0..slots).map(|i| self.choice(i)).collect()
    }

    pub fn set_choice(&mut self, slot: usize, choice: SlotChoice) {
        if self.chosen.len() <= slot {
            self.chosen.resize(slot + 1, SlotChoice::Auto);
        }
        self.chosen[slot] = choice;
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountLives {
    pub twitch: LiveLimit,
    pub kick: LiveLimit,
    pub redeem_twitch: Option<Reward>,
    pub redeem_kick: Option<Reward>,
}

impl AccountLives {
    pub fn limit(&self, site: Site) -> &LiveLimit {
        match site {
            Site::Twitch => &self.twitch,
            Site::Kick => &self.kick,
        }
    }

    pub fn limit_mut(&mut self, site: Site) -> &mut LiveLimit {
        match site {
            Site::Twitch => &mut self.twitch,
            Site::Kick => &mut self.kick,
        }
    }
}

pub const MAX_LIVE_SLOTS: usize = 10;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LivesConfig {
    /// Contas que mantêm lives abertas (a vinculada à Twitch/Kick, normalmente a main). `None` = de
    /// fábrica: a primeira conta.
    pub accounts: Option<Vec<Uuid>>,
    /// Em ordem de prioridade: abrem as primeiras que estiverem no ar.
    pub twitch_channels: Vec<String>,
    pub kick_channels: Vec<String>,
    pub twitch_slots: usize,
    /// 2 de fábrica: a Kick só dá pontos em 2 lives ao mesmo tempo por conta.
    pub kick_slots: usize,
    /// Pegar o baú de bônus da Twitch (+50 a cada ~15 min).
    pub claim_chest: bool,
    pub points_height: f64,
}

impl Default for LivesConfig {
    fn default() -> Self {
        let list = |s: &str| s.split(' ').map(String::from).collect();
        Self {
            accounts: None,
            // Os streamers oficiais do painel de bônus do jogo (outubro de 2026).
            twitch_channels: list("tftoddy clovaobengala axtlol patopapao matta guaxilol1 rodil cogu luccatv faasii biscoitao techzz dersin2k denissnidertv"),
            kick_channels: list("biscoitao yetz surskity"),
            twitch_slots: 2,
            kick_slots: 2,
            claim_chest: true,
            points_height: 640.0,
        }
    }
}

impl LivesConfig {
    pub fn channels(&self, site: Site) -> &[String] {
        match site {
            Site::Twitch => &self.twitch_channels,
            Site::Kick => &self.kick_channels,
        }
    }

    /// As vagas escolhidas na config; quantas abrem de fato depende dos canais (`official::slots`).
    pub fn max_slots(&self, site: Site) -> usize {
        let max = match site {
            Site::Twitch => self.twitch_slots,
            Site::Kick => self.kick_slots,
        };
        max.min(MAX_LIVE_SLOTS)
    }
}

/// Um canal por linha, como aparece no endereço (twitch.tv/rodil → rodil); aceita colar o link.
pub fn parse_channels(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in text.split(|c: char| c == '\n' || c == '\r' || c == ',' || c == ' ') {
        let part = part.trim().trim_end_matches('/');
        let part = part.rsplit('/').next().unwrap_or("").trim_start_matches('@').to_lowercase();
        if !part.is_empty() && !out.contains(&part) {
            out.push(part);
        }
    }
    out
}

pub const MAX_STOCK: i64 = 10_000_000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestockRule {
    pub on: bool,
    /// Item do catálogo do jogo (a pokebola ou a poção; 0 na poção é "melhor custo-benefício").
    pub id: i64,
    pub keep: i64,
    pub below: i64,
}

/// A recompra de uma conta, no formato que o `recompra.js` lê em `configure`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestockConfig {
    pub on: bool,
    pub balls: RestockRule,
    /// Contados juntos; compra sempre o mais barato.
    pub revives: RestockRule,
    /// Contadas juntas.
    pub potions: RestockRule,
    /// Pôr a poção escolhida em 1º na fila da automação "Usar Poções" (a ordem dela é a ordem de gasto).
    pub potion_first: bool,
    /// Nunca comprar a ponto de o ouro ficar abaixo disto.
    pub gold_floor: i64,
}

pub const ULTRA_BALL: i64 = 4;
pub const ULTIMATE_POTION: i64 = 204;

impl Default for RestockConfig {
    fn default() -> Self {
        Self {
            on: false,
            balls: RestockRule { on: true, id: ULTRA_BALL, keep: 30_000, below: 5_000 },
            revives: RestockRule { on: true, id: 0, keep: 500, below: 100 },
            potions: RestockRule { on: true, id: ULTIMATE_POTION, keep: 5_000, below: 2_000 },
            potion_first: true,
            gold_floor: 1_000_000,
        }
    }
}

impl RestockConfig {
    /// O que veio da janela ou de um deck.json editado à mão, dentro dos limites.
    pub fn normalized(mut self) -> Self {
        for rule in [&mut self.balls, &mut self.revives, &mut self.potions] {
            rule.keep = rule.keep.clamp(0, MAX_STOCK);
            rule.below = rule.below.clamp(0, MAX_STOCK);
            rule.id = rule.id.max(0);
        }
        self.gold_floor = self.gold_floor.max(0);
        self
    }
}

/// Uma regra do sniper: um item, ou um pokémon (de uma espécie, ou qualquer um com shiny/P5: o radar), até um
/// teto em ouro e/ou em gemas, comprado pela conta `account`. O tipo fica em texto, conferido em `normalized`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SniperRule {
    pub id: Uuid,
    pub on: bool,
    /// item ou pokemon.
    pub kind: String,
    /// O nome para o painel e o registro (o do catálogo do jogo, ou o que a pessoa escreveu).
    pub name: String,
    pub item_id: i64,
    /// Sem espécie, a regra de pokémon é do radar (qualquer pokémon que passe nos filtros).
    pub species_id: Option<i64>,
    pub shiny: bool,
    pub p5: bool,
    pub min_level: u32,
    /// Preço máximo por unidade em ouro; sem valor, não compra em ouro.
    pub max_gold: Option<i64>,
    /// Preço máximo por unidade em gemas; sem valor, não compra em gemas.
    pub max_gems: Option<i64>,
    /// Quantas unidades comprar ao todo; 0 é sem limite.
    pub qty: u32,
    /// Quantas já comprou.
    pub bought: u32,
    /// A conta que compra.
    pub account: Option<Uuid>,
}

impl Default for SniperRule {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4(),
            on: true,
            kind: "item".into(),
            name: String::new(),
            item_id: 0,
            species_id: None,
            shiny: false,
            p5: false,
            min_level: 0,
            max_gold: None,
            max_gems: None,
            qty: 1,
            bought: 0,
            account: None,
        }
    }
}

impl SniperRule {
    pub fn done(&self) -> bool {
        self.qty > 0 && self.bought >= self.qty
    }

    fn normalized(mut self) -> Self {
        if self.kind != "pokemon" {
            self.kind = "item".into();
        }
        self.name = self.name.chars().take(80).collect();
        self.item_id = self.item_id.max(0);
        self.species_id = self.species_id.filter(|id| *id > 0);
        self.min_level = self.min_level.min(10_000);
        self.max_gold = self.max_gold.filter(|v| *v > 0);
        self.max_gems = self.max_gems.filter(|v| *v > 0);
        self.qty = self.qty.min(1_000_000);
        self
    }
}

/// O sniper do Mercado. Começa em simulação: casa e registra, mas não compra até a pessoa desligar a simulação.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SniperConfig {
    pub on: bool,
    pub simulate: bool,
    /// De quanto em quanto tempo a conta consultora olha o Mercado (a retenção de 2 min deixa folga).
    pub interval_secs: u32,
    /// A conta que consulta; sem ela, a 1ª conta ligada.
    pub scanner: Option<Uuid>,
    /// Nunca deixar o ouro (ou as gemas) da conta compradora abaixo disto.
    pub floor_gold: i64,
    pub floor_gems: i64,
    /// Na ordem: a primeira regra que casa com um anúncio leva.
    pub rules: Vec<SniperRule>,
}

impl Default for SniperConfig {
    fn default() -> Self {
        Self { on: false, simulate: true, interval_secs: 30, scanner: None, floor_gold: 0, floor_gems: 0, rules: Vec::new() }
    }
}

impl SniperConfig {
    pub fn normalized(mut self) -> Self {
        self.interval_secs = self.interval_secs.clamp(15, 120);
        self.floor_gold = self.floor_gold.max(0);
        self.floor_gems = self.floor_gems.max(0);
        self.rules = self.rules.into_iter().take(500).map(SniperRule::normalized).collect();
        self
    }
}

/// Os objetivos do auto hunt (o `goal` que o `autohunt.js` entende).
pub const AUTO_HUNT_GOALS: [&str; 5] = ["xp", "gold", "shiny", "bestiary", "topCatch"];
/// Os tipos do Bestiário do jogo (`TIPOS_BESTIARIO`, os mesmos do dia sazonal).
pub const BESTIARY_TYPES: [&str; 18] = [
    "NORMAL", "FIRE", "WATER", "GRASS", "ELECTRIC", "ICE", "FIGHTING", "POISON", "GROUND", "FLYING", "PSYCHIC", "BUG",
    "ROCK", "GHOST", "DRAGON", "DARK", "STEEL", "FAIRY",
];

/// O auto hunt de uma conta, no formato que o `autohunt.js` lê em `configure`: leva a conta para a melhor hunt do
/// objetivo escolhido (pelo ranking da extensão /hunt) sempre que ela rende mais que a atual (trocar não custa XP).
///
/// Objetivo e focos ficam em texto, conferidos em `normalized`: um valor estranho num deck.json editado à mão vira o
/// padrão, em vez de fazer o arquivo inteiro deixar de abrir (e o deck voltar sem as contas).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoHuntConfig {
    pub on: bool,
    /// xp, gold, shiny, bestiary ou topCatch.
    pub goal: String,
    /// O tipo do Bestiário a completar (NORMAL, FIRE…).
    pub bestiary_type: String,
    /// kills (abates/h do tipo) ou xp (a de mais XP/h entre as hunts do tipo).
    pub bestiary_focus: String,
    /// species (espécies novas/h) ou xp (a de mais XP/h entre as que têm espécie nova).
    pub top_catch_focus: String,
    /// De quanto em quanto tempo o ranking é refeito.
    pub check_minutes: u32,
    /// O timer do painel: quando ligar sozinho (ms desde a época). Só vale desligado.
    pub turn_on_at: Option<u64>,
}

impl Default for AutoHuntConfig {
    fn default() -> Self {
        Self {
            on: false,
            goal: "xp".into(),
            bestiary_type: "NORMAL".into(),
            bestiary_focus: "kills".into(),
            top_catch_focus: "species".into(),
            check_minutes: 5,
            turn_on_at: None,
        }
    }
}

impl AutoHuntConfig {
    /// O que veio do painel ou de um deck.json editado à mão, dentro do que o `autohunt.js` entende.
    pub fn normalized(mut self) -> Self {
        let fallback = Self::default();
        if !AUTO_HUNT_GOALS.contains(&self.goal.as_str()) {
            self.goal = fallback.goal;
        }
        self.bestiary_type = self.bestiary_type.to_uppercase();
        if !BESTIARY_TYPES.contains(&self.bestiary_type.as_str()) {
            self.bestiary_type = fallback.bestiary_type;
        }
        if self.bestiary_focus != "xp" {
            self.bestiary_focus = fallback.bestiary_focus;
        }
        if self.top_catch_focus != "xp" {
            self.top_catch_focus = fallback.top_catch_focus;
        }
        self.check_minutes = self.check_minutes.clamp(1, 60);
        if self.on {
            self.turn_on_at = None;
        }
        self
    }
}

/// As regiões do Prey, na ordem do jogo (`PREY_REGIOES`).
pub const PREY_REGIONS: [&str; 9] = ["kanto", "johto", "hoenn", "sinnoh", "unova", "kalos", "alola", "galar", "paldea"];
/// Os bônus do Prey (`PREY_BONUS`): Dano, Defensivo, Capture Boost e Spawn.
pub const PREY_BONUSES: [&str; 4] = ["dano", "defesa", "captura", "spawn"];

/// Só os valores conhecidos, sem repetir, na ordem do jogo.
fn known(values: &[String], valid: &[&str]) -> Vec<String> {
    valid.iter().filter(|v| values.iter().any(|x| x.to_lowercase() == **v)).map(|v| v.to_string()).collect()
}

/// A meta de estrelas depois da escolha: rola as estrelas enquanto estiverem abaixo de `min`, até `budget_m` milhões
/// por cartela.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreyChaseStars {
    pub on: bool,
    pub min: i64,
    pub budget_m: i64,
}

impl Default for PreyChaseStars {
    fn default() -> Self {
        Self { on: false, min: 4, budget_m: 10 }
    }
}

/// A meta de bônus depois da escolha: rola o bônus enquanto ele não for um dos aceitos, até `budget_m` milhões por
/// cartela.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreyChaseBonus {
    pub on: bool,
    pub bonuses: Vec<String>,
    pub budget_m: i64,
}

impl Default for PreyChaseBonus {
    fn default() -> Self {
        Self { on: false, bonuses: vec!["dano".into(), "captura".into(), "spawn".into()], budget_m: 10 }
    }
}

/// O auto prey de uma conta, no formato que o `autoprey.js` lê em `configure`. Valores em ouro estão em milhões. Os
/// números são com sinal e os textos são conferidos em `normalized`: um valor estranho num deck.json editado à mão vira
/// o padrão, em vez de fazer o arquivo inteiro deixar de abrir.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoPreyConfig {
    pub on: bool,
    /// Calcula e registra o que faria, sem mandar nada ao jogo.
    pub simulate: bool,
    /// auto (as 2 de mais chance), fixed (`regions`) ou keep (as do jogo).
    pub region_mode: String,
    pub regions: Vec<String>,
    /// A cartela 2 entra quando já está liberada (o deck nunca gasta diamantes).
    pub use_card2: bool,
    pub max_list_rolls: i64,
    pub max_bonus_rolls: i64,
    pub max_star_rolls: i64,
    /// Os bônus atrás dos quais vale rolar quando a /hunt diz "daria mais com…".
    pub repair_bonuses: Vec<String>,
    /// E até quantas estrelas.
    pub repair_max_stars: i64,
    /// O teto do dia para as roladas antes da escolha (as metas têm o próprio).
    pub daily_cap_m: i64,
    /// Nunca deixa o ouro abaixo disto.
    pub reserve_m: i64,
    /// Uma opção cuja hunt abre até tantos níveis acima segura a lista: espera o nível em vez de rolar.
    pub near_levels: i64,
    pub chase_stars: PreyChaseStars,
    pub chase_bonus: PreyChaseBonus,
}

impl Default for AutoPreyConfig {
    fn default() -> Self {
        Self {
            on: false,
            simulate: true,
            region_mode: "auto".into(),
            regions: Vec::new(),
            use_card2: true,
            max_list_rolls: 3,
            max_bonus_rolls: 3,
            max_star_rolls: 3,
            repair_bonuses: vec!["dano".into(), "spawn".into()],
            repair_max_stars: 3,
            daily_cap_m: 50,
            reserve_m: 0,
            near_levels: 100,
            chase_stars: PreyChaseStars::default(),
            chase_bonus: PreyChaseBonus::default(),
        }
    }
}

impl AutoPreyConfig {
    /// O que veio do painel ou de um deck.json editado à mão, dentro do que o `autoprey.js` entende.
    pub fn normalized(mut self) -> Self {
        self.regions = known(&self.regions, &PREY_REGIONS);
        if !["auto", "fixed", "keep"].contains(&self.region_mode.as_str()) || (self.region_mode == "fixed" && self.regions.len() < 2) {
            self.region_mode = "auto".into();
        }
        self.max_list_rolls = self.max_list_rolls.clamp(0, 10);
        self.max_bonus_rolls = self.max_bonus_rolls.clamp(0, 10);
        self.max_star_rolls = self.max_star_rolls.clamp(0, 10);
        self.repair_bonuses = known(&self.repair_bonuses, &PREY_BONUSES);
        self.repair_max_stars = self.repair_max_stars.clamp(1, 5);
        self.daily_cap_m = self.daily_cap_m.clamp(0, 100_000);
        self.reserve_m = self.reserve_m.clamp(0, 1_000_000);
        self.near_levels = self.near_levels.clamp(0, 1000);
        self.chase_stars.min = self.chase_stars.min.clamp(2, 5);
        self.chase_stars.budget_m = self.chase_stars.budget_m.clamp(0, 100_000);
        self.chase_bonus.bonuses = known(&self.chase_bonus.bonuses, &PREY_BONUSES);
        self.chase_bonus.budget_m = self.chase_bonus.budget_m.clamp(0, 100_000);
        self
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LayoutMode {
    #[default]
    Grid,
    Columns,
    /// Uma conta ocupa o deck; as outras seguem rodando escondidas.
    Focus,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeckConfig {
    pub accounts: Vec<Account>,
    /// Contas removidas cujo data store foi mantido, para "Restaurar conta removida…".
    pub removed: Vec<Account>,
    /// Data stores de contas removidas com "apagar dados", apagados do disco no próximo início.
    pub pending_delete: Vec<Uuid>,
    pub layout: LayoutMode,
    /// Para onde "voltar" ao sair da conta ampliada.
    pub layout_before_focus: LayoutMode,
    pub focused: Option<Uuid>,
    /// Com 2 contas na grade: uma em cima da outra em vez de lado a lado.
    pub stacked: bool,
    pub zoom: f64,
    /// Ampliar põe o zoom em 100%; voltar devolve este (o que fazia as contas caberem na tela).
    pub zoom_outside_focus: Option<f64>,
    pub window: Option<WindowBounds>,
    pub maximized: bool,
    /// O Modo ULTRA Economia do jogo em todas as contas; a que recarrega volta a ele sozinha.
    pub ultra: bool,
    /// A página vê o "reduzir movimento" ligado e o jogo corta as animações contínuas.
    pub reduce_motion: bool,
    pub lives: LivesConfig,
    /// A extensão /hunt (onde caçar) injetada nas contas.
    pub hunt: bool,
    /// O sniper do Mercado da Comunidade: uma conta consulta, cada regra compra pela sua conta.
    pub sniper: SniperConfig,
}

impl Default for DeckConfig {
    fn default() -> Self {
        Self {
            accounts: Vec::new(),
            removed: Vec::new(),
            pending_delete: Vec::new(),
            layout: LayoutMode::Grid,
            layout_before_focus: LayoutMode::Grid,
            focused: None,
            stacked: false,
            zoom: 1.0,
            zoom_outside_focus: None,
            window: None,
            maximized: false,
            ultra: false,
            reduce_motion: true,
            lives: LivesConfig::default(),
            hunt: false,
            sniper: SniperConfig::default(),
        }
    }
}

impl DeckConfig {
    pub fn load(path: &Path) -> Self {
        let mut config: DeckConfig = fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        config.accounts.truncate(MAX_ACCOUNTS);
        if config.accounts.is_empty() {
            let first = config.new_account();
            config.accounts.push(first);
        }
        config.zoom = closest_zoom(config.zoom);
        config.fix_focus();
        config
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        fs::rename(tmp, path)
    }

    pub fn new_account(&self) -> Account {
        let taken = |name: &str| self.accounts.iter().chain(&self.removed).any(|a| a.name == name);
        let name = (1..)
            .map(|n| format!("Conta {n}"))
            .find(|name| !taken(name))
            .expect("sequência infinita");
        Account {
            id: Uuid::new_v4(),
            name,
            off: false,
            muted: false,
            restock: RestockConfig::default(),
            lives: AccountLives::default(),
            auto_hunt: AutoHuntConfig::default(),
            auto_prey: AutoPreyConfig::default(),
        }
    }

    /// As contas com lives abertas, na ordem do deck.
    pub fn lives_accounts(&self) -> Vec<Uuid> {
        match &self.lives.accounts {
            Some(ids) => self.accounts.iter().filter(|a| ids.contains(&a.id)).map(|a| a.id).collect(),
            None => self.accounts.first().map(|a| vec![a.id]).unwrap_or_default(),
        }
    }

    pub fn set_lives_account(&mut self, id: Uuid, on: bool) {
        let mut ids = self.lives_accounts();
        ids.retain(|x| *x != id);
        if on {
            ids.push(id);
        }
        self.lives.accounts = Some(ids);
    }

    pub fn account_mut(&mut self, id: Uuid) -> Option<&mut Account> {
        self.accounts.iter_mut().find(|a| a.id == id)
    }

    /// Há conta com o timer do auto hunt vencido.
    pub fn auto_hunt_due(&self, now: u64) -> bool {
        self.accounts.iter().any(|a| a.auto_hunt.turn_on_at.is_some_and(|at| at <= now))
    }

    /// Liga o auto hunt das contas com o timer vencido (o timer some) e diz quais foram.
    pub fn turn_on_due_auto_hunts(&mut self, now: u64) -> Vec<Uuid> {
        let mut due = Vec::new();
        for account in &mut self.accounts {
            if account.auto_hunt.turn_on_at.is_some_and(|at| at <= now) {
                account.auto_hunt.on = true;
                account.auto_hunt.turn_on_at = None;
                due.push(account.id);
            }
        }
        due
    }

    /// A conta ampliada sumiu (removida): volta para o layout de antes.
    pub fn fix_focus(&mut self) {
        let exists = self.focused.is_some_and(|id| self.accounts.iter().any(|a| a.id == id));
        if !exists {
            self.focused = None;
            if self.layout == LayoutMode::Focus {
                self.leave_focus();
            }
        }
    }

    pub fn set_layout(&mut self, layout: LayoutMode) {
        match layout {
            LayoutMode::Focus => {
                let Some(id) = self.focused.or_else(|| self.accounts.first().map(|a| a.id)) else { return };
                self.focus(id);
            }
            other if self.layout == LayoutMode::Focus => {
                self.layout_before_focus = other;
                self.leave_focus();
            }
            other => {
                self.layout = other;
                self.layout_before_focus = other;
            }
        }
    }

    pub fn focus(&mut self, id: Uuid) {
        if self.layout != LayoutMode::Focus {
            self.layout_before_focus = self.layout;
            self.zoom_outside_focus = Some(self.zoom);
            self.zoom = 1.0;
        }
        self.layout = LayoutMode::Focus;
        self.focused = Some(id);
    }

    pub fn toggle_focus(&mut self, id: Uuid) {
        if self.layout == LayoutMode::Focus && self.focused == Some(id) {
            self.leave_focus();
        } else {
            self.focus(id);
        }
    }

    fn leave_focus(&mut self) {
        self.layout = match self.layout_before_focus {
            LayoutMode::Focus => LayoutMode::Grid,
            other => other,
        };
        if let Some(zoom) = self.zoom_outside_focus.take() {
            self.zoom = zoom;
        }
    }

    pub fn step_zoom(&mut self, direction: i32) {
        let zoom = self.zoom;
        self.zoom = if direction < 0 {
            ZOOM_LEVELS.iter().rev().copied().find(|z| *z < zoom - 0.001).unwrap_or(ZOOM_LEVELS[0])
        } else {
            ZOOM_LEVELS.iter().copied().find(|z| *z > zoom + 0.001).unwrap_or(ZOOM_LEVELS[ZOOM_LEVELS.len() - 1])
        };
    }
}

pub fn closest_zoom(zoom: f64) -> f64 {
    ZOOM_LEVELS
        .iter()
        .copied()
        .min_by(|a, b| (a - zoom).abs().total_cmp(&(b - zoom).abs()))
        .unwrap_or(1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_accounts() -> DeckConfig {
        let mut config = DeckConfig::default();
        let a = config.new_account();
        config.accounts.push(a);
        let b = config.new_account();
        config.accounts.push(b);
        config
    }

    #[test]
    fn focus_resets_zoom_and_leaving_restores_it() {
        let mut config = two_accounts();
        config.set_layout(LayoutMode::Columns);
        config.zoom = 0.5;
        let id = config.accounts[1].id;
        config.toggle_focus(id);
        assert_eq!((config.layout, config.zoom), (LayoutMode::Focus, 1.0));
        config.toggle_focus(id);
        assert_eq!((config.layout, config.zoom), (LayoutMode::Columns, 0.5));
    }

    #[test]
    fn removing_the_focused_account_leaves_focus() {
        let mut config = two_accounts();
        let id = config.accounts[0].id;
        config.focus(id);
        config.accounts.remove(0);
        config.fix_focus();
        assert_eq!(config.layout, LayoutMode::Grid);
        assert_eq!(config.focused, None);
    }

    #[test]
    fn zoom_steps_through_levels_and_stops_at_the_ends() {
        let mut config = DeckConfig::default();
        config.step_zoom(1);
        assert_eq!(config.zoom, 1.1);
        config.zoom = 0.5;
        config.step_zoom(-1);
        assert_eq!(config.zoom, 0.5);
    }

    #[test]
    fn old_config_without_new_fields_still_loads() {
        let config: DeckConfig = serde_json::from_str(
            r#"{"accounts":[{"id":"6fda33fe-b867-4342-9331-6e953f252a08","name":"Main"}],"stacked":true}"#,
        )
        .unwrap();
        assert_eq!(config.accounts[0].name, "Main");
        assert!(!config.accounts[0].off);
        assert_eq!(config.zoom, 1.0);
        assert!(config.reduce_motion);
        assert_eq!(config.accounts[0].restock.balls.id, ULTRA_BALL);
    }

    #[test]
    fn channels_accept_links_and_at_names() {
        assert_eq!(
            parse_channels("https://kick.com/Yetz/\n@rodil, rodil  twitch.tv/matta"),
            vec!["yetz", "rodil", "matta"]
        );
    }

    #[test]
    fn lives_default_to_the_first_account_until_chosen() {
        let mut config = two_accounts();
        let (a, b) = (config.accounts[0].id, config.accounts[1].id);
        assert_eq!(config.lives_accounts(), vec![a]);
        config.set_lives_account(b, true);
        config.set_lives_account(a, false);
        assert_eq!(config.lives_accounts(), vec![b]);
    }

    #[test]
    fn slot_choices_default_to_auto() {
        let mut limit = LiveLimit::default();
        limit.set_choice(1, SlotChoice::Channel("rodil".into()));
        assert_eq!(limit.choices(3), vec![SlotChoice::Auto, SlotChoice::Channel("rodil".into()), SlotChoice::Auto]);
        let json = serde_json::to_string(&limit.chosen).unwrap();
        assert_eq!(json, r#"[{"kind":"auto"},{"kind":"channel","channel":"rodil"}]"#);
    }

    #[test]
    fn restock_serializes_like_recompra_js_expects() {
        let json = serde_json::to_value(RestockConfig::default()).unwrap();
        assert_eq!(json["potionFirst"], true);
        assert_eq!(json["goldFloor"], 1_000_000);
        assert_eq!(json["potions"]["id"], ULTIMATE_POTION);
        let wild: RestockConfig = serde_json::from_str(r#"{"balls":{"keep":-5,"below":99999999999}}"#).unwrap();
        let fixed = wild.normalized();
        assert_eq!((fixed.balls.keep, fixed.balls.below), (0, MAX_STOCK));
    }

    #[test]
    fn auto_hunt_serializes_like_autohunt_js_expects() {
        let json = serde_json::to_value(AutoHuntConfig::default()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "on": false, "goal": "xp", "bestiaryType": "NORMAL", "bestiaryFocus": "kills",
                "topCatchFocus": "species", "checkMinutes": 5, "turnOnAt": null
            })
        );
        let wild: AutoHuntConfig = serde_json::from_str(
            r#"{"on":true,"marginPct":0.01,"checkMinutes":900,"goal":"???","bestiaryType":"fire","bestiaryFocus":"x"}"#,
        )
        .unwrap();
        let fixed = wild.normalized();
        assert!(fixed.on);
        assert_eq!(fixed.check_minutes, 60);
        assert_eq!((fixed.goal.as_str(), fixed.bestiary_type.as_str()), ("xp", "FIRE"));
        assert_eq!((fixed.bestiary_focus.as_str(), fixed.top_catch_focus.as_str()), ("kills", "species"));
        let top: AutoHuntConfig = serde_json::from_str(r#"{"goal":"topCatch","topCatchFocus":"xp"}"#).unwrap();
        assert_eq!((top.clone().normalized().goal.as_str(), top.normalized().top_catch_focus.as_str()), ("topCatch", "xp"));
    }

    #[test]
    fn auto_hunt_timer_turns_on_only_the_due_accounts() {
        let mut config = two_accounts();
        let (a, b) = (config.accounts[0].id, config.accounts[1].id);
        config.accounts[0].auto_hunt.turn_on_at = Some(1_000);
        config.accounts[1].auto_hunt.turn_on_at = Some(2_000);
        assert!(!config.auto_hunt_due(999));
        assert!(config.turn_on_due_auto_hunts(999).is_empty());
        assert!(config.auto_hunt_due(1_000));
        assert_eq!(config.turn_on_due_auto_hunts(1_000), vec![a]);
        assert_eq!((config.accounts[0].auto_hunt.on, config.accounts[0].auto_hunt.turn_on_at), (true, None));
        assert_eq!((config.accounts[1].auto_hunt.on, config.accounts[1].auto_hunt.turn_on_at), (false, Some(2_000)));
        // O deck ficou fechado na hora marcada: liga quando volta.
        assert_eq!(config.turn_on_due_auto_hunts(9_000), vec![b]);
        assert!(!config.auto_hunt_due(9_000));
    }

    #[test]
    fn turning_auto_hunt_on_drops_the_timer() {
        let timer = AutoHuntConfig { turn_on_at: Some(1_000), ..AutoHuntConfig::default() };
        assert_eq!(timer.clone().normalized().turn_on_at, Some(1_000));
        assert_eq!(AutoHuntConfig { on: true, ..timer }.normalized().turn_on_at, None);
    }

    #[test]
    fn sniper_starts_in_simulation_and_keeps_old_decks_loading() {
        let config = SniperConfig::default();
        assert!(config.simulate && !config.on);
        assert_eq!(config.interval_secs, 30);
        let deck: DeckConfig = serde_json::from_str(r#"{"accounts":[],"hunt":true}"#).unwrap();
        assert_eq!(deck.sniper, SniperConfig::default());
        let wild: SniperConfig = serde_json::from_str(
            r#"{"intervalSecs":1,"floorGold":-5,"rules":[{"kind":"???","maxGold":-1,"maxGems":50,"speciesId":0},{"kind":"pokemon","shiny":true}]}"#,
        )
        .unwrap();
        let fixed = wild.normalized();
        assert_eq!((fixed.interval_secs, fixed.floor_gold), (15, 0));
        assert_eq!(fixed.rules[0].kind, "item");
        assert_eq!((fixed.rules[0].max_gold, fixed.rules[0].max_gems, fixed.rules[0].species_id), (None, Some(50), None));
        assert_eq!((fixed.rules[1].kind.as_str(), fixed.rules[1].shiny), ("pokemon", true));
        assert_ne!(fixed.rules[0].id, fixed.rules[1].id, "regra sem id ganha um novo");
        let done = SniperRule { qty: 2, bought: 2, ..SniperRule::default() };
        assert!(done.done());
        assert!(!SniperRule { qty: 0, bought: 99, ..SniperRule::default() }.done(), "0 é sem limite");
    }

    #[test]
    fn accounts_saved_before_auto_hunt_still_load() {
        let id = Uuid::new_v4();
        let account: Account = serde_json::from_str(&format!(r#"{{"id":"{id}","name":"Main"}}"#)).unwrap();
        assert_eq!(account.auto_hunt, AutoHuntConfig::default());
        assert_eq!(account.auto_prey, AutoPreyConfig::default());
    }

    #[test]
    fn auto_prey_starts_in_simulation_and_serializes_like_autoprey_js_expects() {
        let config = AutoPreyConfig::default();
        assert!(config.simulate && !config.on);
        let json = serde_json::to_value(&config).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "on": false, "simulate": true, "regionMode": "auto", "regions": [], "useCard2": true,
                "maxListRolls": 3, "maxBonusRolls": 3, "maxStarRolls": 3, "repairBonuses": ["dano", "spawn"],
                "repairMaxStars": 3, "dailyCapM": 50, "reserveM": 0, "nearLevels": 100,
                "chaseStars": { "on": false, "min": 4, "budgetM": 10 },
                "chaseBonus": { "on": false, "bonuses": ["dano", "captura", "spawn"], "budgetM": 10 }
            })
        );
    }

    #[test]
    fn auto_prey_normalizes_a_hand_edited_deck() {
        let wild: AutoPreyConfig = serde_json::from_str(
            r#"{"regionMode":"fixed","regions":["Sinnoh","???","hoenn","sinnoh"],"maxListRolls":-2,"maxStarRolls":99,
                "repairBonuses":["spawn","x","dano"],"repairMaxStars":0,"dailyCapM":-1,"nearLevels":5000,
                "chaseStars":{"min":9,"budgetM":-3},"chaseBonus":{"bonuses":["defesa","captura"]}}"#,
        )
        .unwrap();
        let fixed = wild.normalized();
        assert_eq!((fixed.region_mode.as_str(), fixed.regions.clone()), ("fixed", vec!["hoenn".to_string(), "sinnoh".to_string()]));
        assert_eq!((fixed.max_list_rolls, fixed.max_star_rolls, fixed.repair_max_stars), (0, 10, 1));
        assert_eq!(fixed.repair_bonuses, vec!["dano".to_string(), "spawn".to_string()]);
        assert_eq!((fixed.daily_cap_m, fixed.near_levels), (0, 1000));
        assert_eq!((fixed.chase_stars.min, fixed.chase_stars.budget_m), (5, 0));
        assert_eq!(fixed.chase_bonus.bonuses, vec!["defesa".to_string(), "captura".to_string()]);
        assert_eq!(fixed.chase_bonus.budget_m, 10);
        let one: AutoPreyConfig = serde_json::from_str(r#"{"regionMode":"fixed","regions":["kanto"]}"#).unwrap();
        assert_eq!(one.normalized().region_mode, "auto", "fixas com menos de 2 regiões voltam ao automático");
    }
}
