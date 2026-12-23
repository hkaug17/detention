import { Router } from 'express';
import { requireUserPage } from '../auth.js';

export default function webRoutes() {
  const r = Router();

  r.get('/', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('landing', { title: 'Detention - Membean training on autopilot' });
  });

  r.get('/pricing', (req, res) => {
    res.render('pricing', { title: 'Pricing - Detention' });
  });

  r.get('/login', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('login', { title: 'Sign in - Detention' });
  });

  r.get('/register', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('register', { title: 'Get started - Detention' });
  });

  r.get('/app', requireUserPage, (req, res) => {
    const driverMode = String(process.env.DETENTION_REAL_DRIVER || '') === '1' ? 'live' : 'simulator';
    res.render('app', { title: 'Dashboard - Detention', driverMode });
  });

  return r;
}
