//! The golden-game command language (golden/README.md): a game script is a
//! header (`game`, `level`, `seed`, `deck`, `multiplier`) and one command
//! per line. `Script::parse` reads it, `Interpreter` turns it into `Op`s
//! one at a time from the state the runner shows it (`View`), and `drive`
//! is the native runner. `play_and_verify` plays a game and checks its run
//! record with the anti-cheat verifier, the header's setup as the expected
//! run. Pure logic: the caller loads the files. DECISIONS.md, "Golden games".

use crate::cards::CardDb;
use crate::config::Config;
use crate::level::LevelPack;
use crate::match_::{Action, Match, MatchSetup, Phase, Target};
use crate::record::{replay_with, ExpectedRun, ReplayLimits, ReplayMap, ReplaySummary, RunRecord};

// ------------------------------------------------------------------ script

/// The deck a script declares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeckSpec {
    /// `CardDb::starter_deck_ids` of the cards the game is played with.
    Starter,
    /// Card ids in setup order.
    Cards(Vec<String>),
}

/// The setup a script declares; every line is required, so a game never
/// depends on a default that may change.
#[derive(Clone, Debug, PartialEq)]
pub struct Header {
    /// Equal to the file name without `.zt` (checked by the runner).
    pub game: String,
    /// The line of `game`.
    pub game_line: usize,
    /// A level of `levels/` by name.
    pub level: String,
    pub seed: u64,
    pub deck: DeckSpec,
    pub multiplier: f32,
}

/// A card to play: by hand index, or the first hand card with this id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CardRef {
    Index(u32),
    Id(String),
}

/// What an `until` waits for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Until {
    /// The running wave ends (won or lost).
    WaveEnd,
    /// The match is in prep.
    Prep,
    /// The match tick reaches this value.
    Tick(u64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Phase,
    Wave,
    /// The last ended wave's share of its starting civilians still civilians.
    Saved,
    WavesWon,
}

impl Field {
    fn name(self) -> &'static str {
        match self {
            Field::Phase => "phase",
            Field::Wave => "wave",
            Field::Saved => "saved",
            Field::WavesWon => "waves_won",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cmp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

impl Cmp {
    pub fn parse(s: &str) -> Option<Cmp> {
        Some(match s {
            "==" => Cmp::Eq,
            "!=" => Cmp::Ne,
            "<" => Cmp::Lt,
            "<=" => Cmp::Le,
            ">" => Cmp::Gt,
            ">=" => Cmp::Ge,
            _ => return None,
        })
    }
    fn holds<T: PartialOrd>(self, a: T, b: T) -> bool {
        match self {
            Cmp::Eq => a == b,
            Cmp::Ne => a != b,
            Cmp::Lt => a < b,
            Cmp::Le => a <= b,
            Cmp::Gt => a > b,
            Cmp::Ge => a >= b,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Value {
    Phase(Phase),
    Count(u64),
    Fraction(f32),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Expectation {
    pub field: Field,
    pub cmp: Cmp,
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Play { card: CardRef, target: Target },
    Start,
    Next,
    Retry,
    /// Advance this many ticks.
    Step(u64),
    Until(Until),
    Expect(Expectation),
    End,
}

/// A command with its 1-based line number and its text (comment stripped).
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub line: usize,
    pub text: String,
    pub command: Command,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Script {
    pub header: Header,
    pub commands: Vec<Line>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "line {}: {}", self.line, self.message)
    }
}

const HEADER_KEYS: [&str; 5] = ["game", "level", "seed", "deck", "multiplier"];
const PLAY_USAGE: &str = "play <hand index | card id> buildings i,j,...";
const UNTIL_USAGE: &str = "until wave_end | prep | tick <n>";
const EXPECT_USAGE: &str = "expect <field> <op> <value>";

/// The phase as scripts write it (its serde name).
pub fn phase_name(p: Phase) -> &'static str {
    match p {
        Phase::Prep => "prep",
        Phase::Running => "running",
        Phase::WaveWon => "wave_won",
        Phase::WaveLost => "wave_lost",
        Phase::MatchWon => "match_won",
    }
}

fn parse_phase(s: &str) -> Option<Phase> {
    [Phase::Prep, Phase::Running, Phase::WaveWon, Phase::WaveLost, Phase::MatchWon].into_iter().find(|&p| phase_name(p) == s)
}

/// A whole number, `^\d+$` (the grammar of `sim-headless verify`).
fn integer(what: &str, v: &str) -> Result<u64, String> {
    if v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("{what} {v:?}: not a whole number (digits only)"));
    }
    v.parse::<u64>().map_err(|_| format!("{what} {v:?}: over 18446744073709551615"))
}

/// A plain decimal, `^\d+(\.\d+)?$` (the grammar of `sim-headless verify`).
fn decimal(what: &str, v: &str) -> Result<f32, String> {
    let (int, frac) = v.split_once('.').unwrap_or((v, "0"));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let k: Option<f32> = if digits(int) && digits(frac) { v.parse().ok().filter(|k: &f32| k.is_finite()) } else { None };
    k.ok_or_else(|| format!("{what} {v:?}: not a plain decimal number (digits, optionally a point and more digits)"))
}

fn no_args(word: &str, args: &[&str], c: Command) -> Result<Command, String> {
    if args.is_empty() {
        Ok(c)
    } else {
        Err(format!("`{word}` takes no argument"))
    }
}

fn parse_command(word: &str, args: &[&str]) -> Result<Command, String> {
    match word {
        "start" => no_args(word, args, Command::Start),
        "next" => no_args(word, args, Command::Next),
        "retry" => no_args(word, args, Command::Retry),
        "end" => no_args(word, args, Command::End),
        "play" => {
            let [card, kind, list] = args else { return Err(format!("usage: {PLAY_USAGE}")) };
            if *kind != "buildings" {
                return Err(format!("target `{kind}` is not supported yet: {PLAY_USAGE}"));
            }
            let card = if card.bytes().all(|b| b.is_ascii_digit()) {
                CardRef::Index(integer("hand index", card)?.try_into().map_err(|_| format!("hand index {card:?}: too large"))?)
            } else {
                CardRef::Id(card.to_string())
            };
            let buildings = list
                .split(',')
                .map(|b| integer("building", b).and_then(|v| u32::try_from(v).map_err(|_| format!("building {b:?}: too large"))))
                .collect::<Result<Vec<u32>, String>>()?;
            Ok(Command::Play { card, target: Target::Buildings(buildings) })
        }
        "step" => {
            let [n] = args else { return Err("usage: step <ticks>".into()) };
            let n = integer("step", n)?;
            if n == 0 {
                return Err("step needs at least 1 tick".into());
            }
            Ok(Command::Step(n))
        }
        "until" => match args {
            ["wave_end"] => Ok(Command::Until(Until::WaveEnd)),
            ["prep"] => Ok(Command::Until(Until::Prep)),
            ["tick", n] => Ok(Command::Until(Until::Tick(integer("tick", n)?))),
            _ => Err(format!("usage: {UNTIL_USAGE}")),
        },
        "expect" => {
            let [field, op, value] = args else { return Err(format!("usage: {EXPECT_USAGE}")) };
            let cmp = Cmp::parse(op).ok_or_else(|| format!("operator {op:?}: one of == != < <= > >="))?;
            let (field, value) = match *field {
                "phase" => {
                    if !matches!(cmp, Cmp::Eq | Cmp::Ne) {
                        return Err("phase compares with == or != only".into());
                    }
                    let p = parse_phase(value).ok_or_else(|| format!("phase {value:?}: one of prep, running, wave_won, wave_lost, match_won"))?;
                    (Field::Phase, Value::Phase(p))
                }
                "wave" => (Field::Wave, Value::Count(integer("wave", value)?)),
                "waves_won" => (Field::WavesWon, Value::Count(integer("waves_won", value)?)),
                "saved" => (Field::Saved, Value::Fraction(decimal("saved", value)?)),
                f => return Err(format!("unknown field `{f}`: phase, wave, saved or waves_won")),
            };
            Ok(Command::Expect(Expectation { field, cmp, value }))
        }
        w => Err(format!("unknown command `{w}`")),
    }
}

fn game_name(args: &[&str]) -> Result<String, String> {
    let [name] = args else { return Err("game takes one name".into()) };
    if name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_') {
        Ok(name.to_string())
    } else {
        Err(format!("game name {name:?}: lowercase letters, digits, - and _ only"))
    }
}

impl Script {
    pub fn parse(text: &str) -> Result<Script, ParseError> {
        let mut game = None;
        let mut game_line = 0;
        let mut level = None;
        let mut seed = None;
        let mut deck = None;
        let mut multiplier = None;
        let mut commands: Vec<Line> = Vec::new();
        let mut last = 0;
        for (i, raw) in text.lines().enumerate() {
            let line = i + 1;
            let err = |message: String| ParseError { line, message };
            let code = raw.split('#').next().unwrap_or("").trim();
            if code.is_empty() {
                continue;
            }
            last = line;
            let words: Vec<&str> = code.split_whitespace().collect();
            let (word, args) = (words[0], &words[1..]);
            if HEADER_KEYS.contains(&word) {
                if !commands.is_empty() {
                    return Err(err(format!("header line `{word}` after the first command")));
                }
                let dup = match word {
                    "game" => {
                        game_line = line;
                        game.replace(game_name(args).map_err(err)?).is_some()
                    }
                    "level" => {
                        let [name] = args else { return Err(err("level takes one name".into())) };
                        level.replace(name.to_string()).is_some()
                    }
                    "seed" => {
                        let [v] = args else { return Err(err("seed takes one number".into())) };
                        seed.replace(integer("seed", v).map_err(err)?).is_some()
                    }
                    "deck" => {
                        let ids: Vec<String> = args.iter().flat_map(|a| a.split(',')).filter(|s| !s.is_empty()).map(String::from).collect();
                        let d = match ids.as_slice() {
                            [] => return Err(err("deck needs `starter` or card ids".into())),
                            [s] if s == "starter" => DeckSpec::Starter,
                            _ => DeckSpec::Cards(ids),
                        };
                        deck.replace(d).is_some()
                    }
                    _ => {
                        let [v] = args else { return Err(err("multiplier takes one number".into())) };
                        multiplier.replace(decimal("multiplier", v).map_err(err)?).is_some()
                    }
                };
                if dup {
                    return Err(err(format!("`{word}` given twice")));
                }
                continue;
            }
            if commands.last().is_some_and(|l| l.command == Command::End) {
                return Err(err(format!("`{word}` after `end`: nothing runs after the end of the game")));
            }
            let command = parse_command(word, args).map_err(err)?;
            commands.push(Line { line, text: code.split_whitespace().collect::<Vec<_>>().join(" "), command });
        }
        // Missing header lines are reported at the first command (or the
        // last line when there is none).
        let at = commands.first().map_or(last.max(1), |l| l.line);
        let missing = |k: &str| ParseError { line: at, message: format!("missing header line `{k}`") };
        let header = Header {
            game: game.ok_or_else(|| missing("game"))?,
            game_line,
            level: level.ok_or_else(|| missing("level"))?,
            seed: seed.ok_or_else(|| missing("seed"))?,
            deck: deck.ok_or_else(|| missing("deck"))?,
            multiplier: multiplier.ok_or_else(|| missing("multiplier"))?,
        };
        Ok(Script { header, commands })
    }
}

// ------------------------------------------------------------- interpreter

/// What the interpreter sees of the match between two ops.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub phase: Phase,
    pub wave: u8,
    pub tick: u64,
    pub waves_won: u32,
    /// `WaveResult::saved` of the last ended wave; `None` before any.
    pub saved: Option<f32>,
    /// Card ids in hand, in order.
    pub hand: Vec<String>,
}

impl View {
    pub fn of(m: &Match) -> View {
        View {
            phase: m.phase(),
            wave: m.wave(),
            tick: m.tick(),
            waves_won: m.results().iter().filter(|r| r.won).count() as u32,
            saved: m.results().last().map(|r| r.saved()),
            hand: m.hand_ids().into_iter().map(String::from).collect(),
        }
    }
}

/// When a step op stops.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// The phase is no longer `Running`.
    WaveEnd,
    Prep,
    /// The match tick reaches this value.
    Tick(u64),
}

impl Stop {
    pub fn reached(self, phase: Phase, tick: u64) -> bool {
        match self {
            Stop::WaveEnd => phase != Phase::Running,
            Stop::Prep => phase == Phase::Prep,
            Stop::Tick(t) => tick >= t,
        }
    }
}

/// Which check of a game failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Check {
    /// The script doesn't parse (or its name isn't its file's).
    Parse,
    /// The match can't be built from the header (level, deck, multiplier).
    Setup,
    /// An action was refused, or a step didn't reach its condition.
    Action,
    Expectation,
    /// The game's run record was rejected by the verifier.
    AntiCheat,
    /// The game's content is not the one in `golden/MANIFEST`.
    Manifest,
}

impl std::fmt::Display for Check {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Check::Parse => "parse",
            Check::Setup => "setup",
            Check::Action => "action",
            Check::Expectation => "expectation",
            Check::AntiCheat => "anti-cheat",
            Check::Manifest => "manifest",
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub check: Check,
    pub line: Option<usize>,
    /// The line's command ("" when unknown).
    pub text: String,
    pub message: String,
}

impl Failure {
    pub fn new(check: Check, message: impl Into<String>) -> Failure {
        Failure { check, line: None, text: String::new(), message: message.into() }
    }
    fn at(check: Check, l: &Line, message: String) -> Failure {
        Failure { check, line: Some(l.line), text: l.text.clone(), message }
    }
}

impl From<ParseError> for Failure {
    fn from(e: ParseError) -> Failure {
        Failure { check: Check::Parse, line: Some(e.line), text: String::new(), message: e.message }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match (self.line, self.text.as_str()) {
            (Some(n), "") => write!(f, "line {n}: {}", self.message),
            (Some(n), t) => write!(f, "line {n} (`{t}`): {}", self.message),
            (None, _) => f.write_str(&self.message),
        }
    }
}

/// What the runner does next.
#[derive(Clone, Debug, PartialEq)]
pub enum Op {
    /// Apply this action; a refusal is a `Check::Action` failure at `line`.
    Apply { line: usize, action: Action },
    /// Step until `stop` is reached, at most `max_ticks` ticks; not reached
    /// by then is a `Check::Action` failure at `line`.
    Step { line: usize, stop: Stop, max_ticks: u64 },
    /// The game is over: take the record.
    Done,
    Fail(Failure),
}

/// The script as a state machine: each `next` takes the state after the
/// previous op and returns the next op. Expectations are checked here, on
/// the view, so a runner only applies actions and steps (natively, in
/// WASM, or through the browser's worker).
pub struct Interpreter {
    commands: Vec<Line>,
    pc: usize,
    limits: ReplayLimits,
    done: bool,
}

impl Interpreter {
    /// Steps are bounded by the verifier's limits: none may run longer than
    /// a wave or a prep may last, nor past the match's tick bound.
    pub fn new(script: &Script, limits: ReplayLimits) -> Interpreter {
        Interpreter { commands: script.commands.clone(), pc: 0, limits, done: false }
    }

    pub fn next(&mut self, view: &View) -> Op {
        while !self.done {
            let Some(l) = self.commands.get(self.pc) else { break };
            self.pc += 1;
            let fail = |check, msg: String| Op::Fail(Failure::at(check, l, msg));
            let step = |stop| {
                let max_ticks = self.limits.max_wave_ticks.max(self.limits.max_prep_ticks).min(self.limits.max_ticks.saturating_sub(view.tick));
                Op::Step { line: l.line, stop, max_ticks }
            };
            let apply = |action| Op::Apply { line: l.line, action };
            let op = match &l.command {
                Command::Expect(x) => match check(x, view) {
                    Ok(()) => continue,
                    Err(msg) => fail(Check::Expectation, msg),
                },
                Command::End => break,
                Command::Play { card, target } => {
                    let hand_index = match card {
                        CardRef::Index(i) => *i,
                        CardRef::Id(id) => match view.hand.iter().position(|c| c == id) {
                            Some(i) => i as u32,
                            None => return self.failed(fail(Check::Action, format!("no `{id}` in hand ({})", view.hand.join(", ")))),
                        },
                    };
                    apply(Action::PlayCard { hand_index, target: target.clone() })
                }
                Command::Start => apply(Action::StartWave),
                Command::Next => apply(Action::NextWave),
                Command::Retry => apply(Action::RetryWave),
                Command::Step(n) => step(Stop::Tick(view.tick.saturating_add(*n))),
                Command::Until(Until::WaveEnd) if view.phase != Phase::Running => fail(Check::Action, format!("no wave is running (phase {})", phase_name(view.phase))),
                Command::Until(Until::WaveEnd) => step(Stop::WaveEnd),
                Command::Until(Until::Prep) => step(Stop::Prep),
                Command::Until(Until::Tick(t)) if *t < view.tick => fail(Check::Action, format!("tick {t} is already past (tick {})", view.tick)),
                Command::Until(Until::Tick(t)) => step(Stop::Tick(*t)),
            };
            return self.failed(op);
        }
        self.done = true;
        Op::Done
    }

    /// A failure ends the script: later calls return `Done`.
    fn failed(&mut self, op: Op) -> Op {
        if matches!(op, Op::Fail(_)) {
            self.done = true;
        }
        op
    }
}

fn check(x: &Expectation, v: &View) -> Result<(), String> {
    let found = match (x.field, x.value) {
        (Field::Phase, Value::Phase(p)) => ((x.cmp == Cmp::Eq) == (v.phase == p), phase_name(v.phase).to_string()),
        (Field::Wave, Value::Count(n)) => (x.cmp.holds(v.wave as u64, n), v.wave.to_string()),
        (Field::WavesWon, Value::Count(n)) => (x.cmp.holds(v.waves_won as u64, n), v.waves_won.to_string()),
        (Field::Saved, Value::Fraction(k)) => match v.saved {
            Some(s) => (x.cmp.holds(s, k), s.to_string()),
            None => return Err("no wave has ended yet: saved is unknown".into()),
        },
        _ => unreachable!("the parser pairs each field with its value kind"),
    };
    match found {
        (true, _) => Ok(()),
        (false, now) => Err(format!("{} is {now}", x.field.name())),
    }
}

// ------------------------------------------------------------------ runner

/// The native runner: applies the ops to `m` until the script ends. Steps
/// are `Match::step` (no clock): headless time is ticks, never wall time.
pub fn drive(it: &mut Interpreter, m: &mut Match) -> Result<(), Failure> {
    loop {
        match it.next(&View::of(m)) {
            Op::Apply { line, action } => {
                let name = action.name();
                m.apply(action).map_err(|e| Failure { check: Check::Action, line: Some(line), text: String::new(), message: format!("{name} refused: {e}") })?;
            }
            Op::Step { line, stop, max_ticks } => {
                let mut n = 0;
                while !stop.reached(m.phase(), m.tick()) {
                    if n == max_ticks {
                        return Err(Failure { check: Check::Action, line: Some(line), text: String::new(), message: format!("not reached within {max_ticks} ticks (the verifier's limit)") });
                    }
                    m.step();
                    n += 1;
                }
            }
            Op::Done => return Ok(()),
            Op::Fail(f) => return Err(f),
        }
    }
}

/// The deck the header declares, as card ids.
pub fn deck_ids(script: &Script, cards: &CardDb) -> Vec<String> {
    match &script.header.deck {
        DeckSpec::Starter => cards.starter_deck_ids(),
        DeckSpec::Cards(ids) => ids.clone(),
    }
}

pub fn setup(script: &Script, cards: &CardDb) -> MatchSetup {
    MatchSetup { seed: script.header.seed, population_multiplier: script.header.multiplier, deck: deck_ids(script, cards) }
}

/// The header's setup as the run the server would have issued.
pub fn expected_run(script: &Script, cards: &CardDb) -> ExpectedRun {
    let s = setup(script, cards);
    ExpectedRun { seed: Some(s.seed), deck: Some(s.deck), population_multiplier: Some(s.population_multiplier) }
}

/// A game played and verified.
#[derive(Debug)]
pub struct Played {
    pub record: RunRecord,
    pub summary: ReplaySummary,
}

/// Play `script` on `level` (the one its header names), take the run record
/// at its end, and verify it with `replay_with` and the header's setup as
/// the expected run.
pub fn play_and_verify(script: &Script, level: &LevelPack, cfg: Config, cards: CardDb) -> Result<Played, Failure> {
    let limits = ReplayLimits::for_config(&cfg);
    let mut m = Match::new_with_cards(level, cfg.clone(), cards.clone(), setup(script, &cards)).map_err(|e| Failure::new(Check::Setup, format!("the match can't be built: {e}")))?;
    let mut it = Interpreter::new(script, limits.clone());
    drive(&mut it, &mut m).map_err(|mut f| {
        // The text of the line, for the runner's message.
        if let Some(l) = script.commands.iter().find(|l| Some(l.line) == f.line) {
            f.text = l.text.clone();
        }
        f
    })?;
    let record = RunRecord::from_match(&m);
    let summary = replay_with(&record, ReplayMap::Level(level), Some(&expected_run(script, &cards)), cfg, cards, &limits, &mut |_| true)
        .map_err(|e| Failure::new(Check::AntiCheat, format!("the run record is rejected: {e}")))?;
    Ok(Played { record, summary })
}
