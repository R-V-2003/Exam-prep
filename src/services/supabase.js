// Supabase Backend Service
// Free tier: 500MB database, 50K monthly active users, unlimited API requests
//
// SETUP (one-time, 2 minutes):
// 1. Go to https://supabase.com → Sign up free with GitHub
// 2. Click "New Project" → name it "govprep" → set a DB password → create
// 3. Go to Project Settings → API → copy "Project URL" and "anon public" key
// 4. Paste into your .env file as VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
// 5. Go to Authentication → Providers → enable Email (disable "Confirm email" for dev)
// 6. Go to SQL Editor → run the SQL below to create the table:
//
//    create table public.user_data (
//      id uuid references auth.users on delete cascade primary key,
//      display_name text,
//      test_history jsonb default '[]'::jsonb,
//      streak_info jsonb default '{"count": 0, "lastDate": null}'::jsonb,
//      studied_topics jsonb default '[]'::jsonb,
//      target_exam text default 'BCI',
//      created_at timestamptz default now()
//    );
//
//    alter table public.user_data enable row level security;
//
//    drop policy if exists "Users can read own data" on public.user_data;
//
//    create policy "Anyone can read user_data" on public.user_data
//      for select using (true);
//
//    create policy "Users can update own data" on public.user_data
//      for update using (auth.uid() = id);
//
//    create policy "Users can insert own data" on public.user_data
//      for insert with check (auth.uid() = id);

import { createClient } from '@supabase/supabase-js';
import { pyqOfflineBank } from '../data/pyqOfflineBank.js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

const isConfigured = !!(supabaseUrl && supabaseAnonKey);

let supabase = null;
let cachedUser = null;
let cloudReachable = isConfigured;
let healthPromise = null;

if (isConfigured) {
  supabase = createClient(supabaseUrl, supabaseAnonKey);
  supabase.auth.onAuthStateChange((event, session) => {
    cachedUser = session?.user || null;
  });
}

function isNetworkFailure(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('network') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('load failed') ||
    msg.includes('aborted') ||
    msg.includes('timeout')
  );
}

function withTimeout(promise, ms = 3000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('Cloud request timeout')), ms)),
  ]);
}

export const supabaseService = {
  isConfigured() {
    return isConfigured;
  },

  isCloudReachable() {
    return isConfigured && cloudReachable;
  },

  isNetworkFailure,

  async checkCloudHealth(timeoutMs = 2200) {
    if (!isConfigured) {
      cloudReachable = false;
      return false;
    }
    if (healthPromise) return healthPromise;

    healthPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${supabaseUrl}/auth/v1/settings`, {
          headers: { apikey: supabaseAnonKey },
          signal: controller.signal,
        });
        cloudReachable = res.ok;
      } catch {
        cloudReachable = false;
      } finally {
        clearTimeout(timer);
      }
      return cloudReachable;
    })();

    return healthPromise;
  },

  getClient() {
    return supabase;
  },

  // ========== AUTH ==========

  async register(email, password, displayName) {
    if (!supabase) throw new Error('Supabase not configured');

    try {
      const { data, error } = await withTimeout(
        supabase.auth.signUp({
          email,
          password,
          options: {
            data: { display_name: displayName }
          }
        }),
        6000
      );

      if (error) throw error;

      if (data.user && data.session) {
        try {
          await supabase.from('user_data').insert({
            id: data.user.id,
            display_name: displayName || email.split('@')[0],
            test_history: [],
            streak_info: { count: 0, lastDate: null },
            studied_topics: [],
            target_exam: 'BCI'
          });
        } catch (insertErr) {
          console.warn('Non-fatal user_data insert error:', insertErr);
        }
      }

      cloudReachable = true;
      return { user: data.user, session: data.session };
    } catch (err) {
      if (isNetworkFailure(err)) cloudReachable = false;
      throw err;
    }
  },

  async login(email, password) {
    if (!supabase) throw new Error('Supabase not configured');

    try {
      const { data, error } = await withTimeout(
        supabase.auth.signInWithPassword({
          email,
          password
        }),
        6000
      );

      if (error) throw error;
      cloudReachable = true;
      return data.user;
    } catch (err) {
      if (isNetworkFailure(err)) cloudReachable = false;
      throw err;
    }
  },

  async logout() {
    if (!supabase) return;
    try {
      await withTimeout(supabase.auth.signOut(), 2000);
    } catch {}
    cachedUser = null;
  },

  async getCurrentUser() {
    if (!supabase || !cloudReachable) return null;
    if (cachedUser) return cachedUser;
    try {
      const { data } = await withTimeout(supabase.auth.getUser(), 2500);
      cachedUser = data?.user || null;
      return cachedUser;
    } catch (err) {
      if (isNetworkFailure(err)) cloudReachable = false;
      return null;
    }
  },

  getCachedUser() {
    return cachedUser;
  },

  getCurrentSession() {
    if (!supabase) return null;
    return supabase.auth.getSession();
  },

  onAuthChange(callback) {
    if (!supabase) return { data: { subscription: { unsubscribe: () => {} } } };
    return supabase.auth.onAuthStateChange((event, session) => {
      callback(session?.user || null, event);
    });
  },

  // ========== USER DATA ==========

  async getUserData() {
    if (!supabase || !cloudReachable) return null;
    const user = await this.getCurrentUser();
    if (!user) return null;

    try {
      const { data, error } = await withTimeout(
        supabase.from('user_data').select('*').eq('id', user.id).single(),
        2500
      );
      if (error) return null;
      return data;
    } catch {
      return null;
    }
  },

  async getAllUsersData() {
    if (!supabase || !cloudReachable) return [];
    try {
      const { data, error } = await withTimeout(
        supabase.from('user_data').select('*'),
        2500
      );
      if (error) return [];
      return data || [];
    } catch {
      return [];
    }
  },

  async saveTestResult(testResult) {
    const user = await this.getCurrentUser();
    if (!user || !supabase) return null;

    const record = {
      id: testResult.id || 'test_' + Date.now(),
      date: new Date().toISOString(),
      ...testResult
    };

    // Get current history and append
    const userData = await this.getUserData();
    const history = userData?.test_history || [];
    history.unshift(record);

    await supabase
      .from('user_data')
      .update({ test_history: history })
      .eq('id', user.id);

    await this.updateStreak();
    return record;
  },

  async updateStreak() {
    const user = await this.getCurrentUser();
    if (!user || !supabase) return;

    const userData = await this.getUserData();
    const info = userData?.streak_info || { count: 0, lastDate: null };
    const today = new Date().toDateString();

    if (!info.lastDate) {
      info.count = 1;
      info.lastDate = today;
    } else {
      const last = new Date(info.lastDate).toDateString();
      if (last !== today) {
        const diffTime = Math.abs(new Date(today) - new Date(last));
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        info.count = diffDays === 1 ? info.count + 1 : 1;
        info.lastDate = today;
      }
    }

    await supabase
      .from('user_data')
      .update({ streak_info: info })
      .eq('id', user.id);
  },

  async markTopicStudied(topic) {
    const user = await this.getCurrentUser();
    if (!user || !supabase || !topic) return;

    const userData = await this.getUserData();
    const topics = userData?.studied_topics || [];
    if (!topics.includes(topic)) {
      topics.push(topic);
      await supabase
        .from('user_data')
        .update({ studied_topics: topics })
        .eq('id', user.id);
    }
  },

  async getStudiedTopics() {
    const data = await this.getUserData();
    return data?.studied_topics || [];
  },

  async getTestHistory() {
    const data = await this.getUserData();
    return data?.test_history || [];
  },

  async getStreakInfo() {
    const data = await this.getUserData();
    return data?.streak_info || { count: 0, lastDate: null };
  },

  getDisplayName() {
    if (!supabase) return 'Guest';
    return cachedUser?.user_metadata?.display_name || cachedUser?.email?.split('@')[0] || 'User';
  },

  async uploadUserData(data) {
    const user = await this.getCurrentUser();
    if (!user || !supabase) return;
    const { error } = await supabase
      .from('user_data')
      .update(data)
      .eq('id', user.id);
    if (error) {
      console.error('Error uploading user data to Supabase:', error);
    }
  },

  // ========== STUDY GUIDES CACHING ==========

  async getStudyGuide(topic) {
    if (!supabase || !cloudReachable) return null;
    try {
      const { data, error } = await withTimeout(
        supabase.from('study_guides').select('content').eq('topic', topic).maybeSingle(),
        2500
      );
      if (error) return null;
      return data?.content || null;
    } catch {
      return null;
    }
  },

  async saveStudyGuide(subject, topic, content) {
    if (!supabase || !cloudReachable) return;
    try {
      await supabase.from('study_guides').insert({ subject, topic, content });
    } catch {}
  },

  // ========== SYLLABUS & PYQ RETRIEVAL ==========

  async getSyllabusDescription(subjectName) {
    if (!supabase || !cloudReachable) return null;
    try {
      const { data, error } = await withTimeout(
        supabase.from('syllabus_info').select('official_description').ilike('subject_name', `%${subjectName}%`).maybeSingle(),
        2500
      );
      if (error) return null;
      return data?.official_description || null;
    } catch {
      return null;
    }
  },

  async getRelevantPYQs(subjectName, topicName) {
    const offlineFallback = () => {
      const all = [
        ...(pyqOfflineBank['Basic - Paper I'] || []),
        ...(pyqOfflineBank['Basic - Paper II'] || []),
      ];
      const kw = (topicName || subjectName || '').toLowerCase().split(/\s+/).find(w => w.length > 3);
      if (!kw) return all.slice(0, 4);
      const matched = all.filter(q =>
        (q.subject || '').toLowerCase().includes(kw) || (q.question || '').toLowerCase().includes(kw)
      );
      return (matched.length > 0 ? matched : all).slice(0, 4);
    };

    if (!supabase || !cloudReachable) return offlineFallback();
    try {
      let query = supabase.from('pyqs').select('*');
      if (subjectName) query = query.ilike('subject', `%${subjectName}%`);
      if (topicName) {
        const keywords = topicName.split(/\s+/).filter(w => w.length > 3).slice(0, 3);
        if (keywords.length > 0) {
          query = query.or(keywords.map(w => `question.ilike.%${w}%`).join(','));
        } else {
          query = query.or(`question.ilike.%${topicName}%`);
        }
      }
      const { data, error } = await withTimeout(query.limit(4), 2500);
      if (error || !data || data.length === 0) return offlineFallback();
      return data;
    } catch {
      return offlineFallback();
    }
  },

  async getFullPaper(paperIdentifier) {
    const offlineList = pyqOfflineBank[paperIdentifier] || [];
    if (!supabase || !cloudReachable) return offlineList;

    try {
      const { data, error } = await withTimeout(
        supabase
          .from('pyqs')
          .select('*')
          .eq('paper_type', paperIdentifier)
          .order('id', { ascending: false })
          .limit(100),
        3000
      );

      if (error || !data || data.length === 0) {
        return offlineList;
      }

      data.reverse();
      return data.map(q => ({
        id: q.id,
        subject: q.subject || "General",
        topic: q.topic || "PYQ",
        question: q.question,
        options: q.options || [],
        correctIndex: q.correct_index,
        explanation: q.explanation || ""
      }));
    } catch {
      return offlineList;
    }
  }
};
