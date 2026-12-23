/**
 * @fileoverview Theme management system with dark/light mode support
 * @author BRADSEC
 */

import { DOMCache } from './dom-cache.js?v=1.4.0';

// Theme constants
const THEMES = {
  LIGHT: 'light',
  DARK: 'dark'
};

const THEME_COLORS = {
  [THEMES.LIGHT]: '#f3f4f6',
  [THEMES.DARK]: '#16181c'
};

/**
 * Theme Manager Class
 * Handles theme switching, persistence, and UI updates
 */
class ThemeManager {
  constructor() {
    this.currentTheme = this.getInitialTheme();
    this.init();
  }

  /**
   * Gets the initial theme from localStorage, cookies, or system preference
   * @returns {string} Theme name
   */
  getInitialTheme() {
    try {
      // Check localStorage first
      const savedTheme = localStorage.getItem('theme');
      if (savedTheme && Object.values(THEMES).includes(savedTheme)) {
        return savedTheme;
      }
    } catch (error) {
      console.warn('Error getting initial theme:', error);
    }

    // Check cookies
    const cookieTheme = this.getCookieTheme();
    if (cookieTheme && Object.values(THEMES).includes(cookieTheme)) {
      return cookieTheme;
    }

    // Check system preference
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return THEMES.DARK;
    }

    return THEMES.LIGHT;
  }

  /**
   * Extracts theme from document cookies
   * @returns {string|null} Theme from cookie or null
   */
  getCookieTheme() {
    try {
      const cookie = document.cookie
        .split('; ')
        .find(row => row.startsWith('theme='));
      return cookie ? cookie.split('=')[1] : null;
    } catch (error) {
      console.warn('Error reading theme cookie:', error);
      return null;
    }
  }

  /**
   * Sets the theme and updates UI elements
   * @param {string} theme - Theme to set
   * @param {{save?: boolean}} options - save: false applies without storing a choice
   */
  setTheme(theme, { save = true } = {}) {
    if (!Object.values(THEMES).includes(theme)) {
      console.warn('Invalid theme:', theme);
      return;
    }

    try {
      const themeColorMeta = DOMCache.querySelector('meta[name="theme-color"]');

      document.documentElement.setAttribute('data-theme', theme);

      // Update meta theme color
      if (themeColorMeta) {
        themeColorMeta.content = THEME_COLORS[theme];
      }

      this.currentTheme = theme;
      if (save) this.saveTheme(theme);
    } catch (error) {
      console.error('Error setting theme:', error);
    }
  }

  /**
   * Saves theme to localStorage and cookies
   * @param {string} theme - Theme to save
   */
  saveTheme(theme) {
    try {
      // Cookie first: it still works when storage is blocked.
      document.cookie = `theme=${theme}; path=/; max-age=31536000; SameSite=Strict`;
      localStorage.setItem('theme', theme);
    } catch (error) {
      console.warn('Error saving theme:', error);
    }
  }

  /**
   * Toggles between light and dark themes
   */
  toggleTheme() {
    const newTheme = this.currentTheme === THEMES.DARK ? THEMES.LIGHT : THEMES.DARK;
    this.setTheme(newTheme);
  }

  /**
   * Initializes the theme system
   */
  init() {
    // Only an explicit toggle is saved, so a visitor who never chose a theme
    // keeps following the system preference.
    this.setTheme(this.currentTheme, { save: false });
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
      this.setTheme(this.getInitialTheme(), { save: false });
    });

    // Setup theme switcher when DOM is ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this.setupThemeSwitcher());
    } else {
      this.setupThemeSwitcher();
    }
  }

  /**
   * Sets up the theme switcher button event listener
   */
  setupThemeSwitcher() {
    const themeSwitcher = DOMCache.getElementById('theme-switcher');
    if (themeSwitcher) {
      // A native button already turns Enter and Space into clicks.
      themeSwitcher.addEventListener('click', () => this.toggleTheme());
    }
  }
}

// Initialize theme manager immediately
new ThemeManager();

// No exports needed - theme manager is self-contained
