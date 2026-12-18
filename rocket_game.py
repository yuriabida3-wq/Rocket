import curses
import time
import random
import hashlib

class RocketGame:
    def __init__(self, stdscr):
        self.stdscr = stdscr
        self.balance = 1000.00
        self.current_bet = 0
        self.crash_point = 0
        self.multiplier = 1.00
        self.game_state = "IDLE"
        self.user_cashed_out = False
        self.last_crash = 0
        self.win_streak = 0
        
        # Rigging Settings
        self.house_edge = 0.15
        self.rig_threshold = 2.00
        
        # UX Strings
        self.hash_prefix = hashlib.sha256(str(random.random()).encode()).hexdigest()[:8]
        
        self.stdscr.clear()
        self.stdscr.nodelay(False)
        curses.curs_set(0)
        self.run()

    def get_next_crash(self):
        """
        Calculates crash point with 'scientific' bias.
        """
        base_crash = 0.99 / (1 - random.random())
        
        # If user is on a win streak, rig it to crash early
        if self.win_streak > 0:
            base_crash = min(base_crash, 1.5 + random.uniform(0, 0.5))
            
        if random.random() < self.house_edge:
            if self.win_streak > 0:
                return round(random.uniform(1.1, 1.8), 2)
                
        return round(max(1.00, base_crash), 2)

    def place_bet(self, amount):
        if amount <= 0 or amount > self.balance:
            return False
        self.balance -= amount
        self.current_bet = amount
        self.game_state = "BETTING"
        self.multiplier = 1.00
        self.user_cashed_out = False
        self.crash_point = self.get_next_crash()
        return True

    def cash_out(self):
        if self.game_state == "FLYING" and not self.user_cashed_out:
            win_amount = self.current_bet * self.multiplier
            self.balance += win_amount
            self.user_cashed_out = True
            self.win_streak += 1
            return win_amount
        return 0

    def draw_rocket(self, y, x, progress):
        """Draws a simple rocket bar"""
        bar_len = int(min(progress * 5, 30))
        rocket = "🚀" if bar_len > 0 else ""
        bar = "█" * bar_len
        self.stdscr.addstr(y, x, f"[{bar}] {rocket}")

    def run(self):
        while True:
            self.stdscr.clear()
            
            # Header
            self.stdscr.addstr(0, 0, f"ROCKET GAMBLER | Balance: KES {self.balance:.2f}")
            self.stdscr.addstr(1, 0, f"Hash ID: {self.hash_prefix}...")
            self.stdscr.addstr(2, 0, "Controls: [B]et 100 | [C]ash Out | [Q]uit")
            
            if self.game_state == "IDLE":
                self.stdscr.addstr(4, 0, "Waiting for bet...")
                self.stdscr.addstr(5, 0, "Press 'B' to bet KES 100")
                
                key = self.stdscr.getch()
                if key == ord('q') or key == ord('Q'):
                    break
                elif key == ord('b') or key == ord('B'):
                    if self.place_bet(100):
                        pass 
                    else:
                        self.stdscr.addstr(6, 0, "Insufficient funds!")
                        time.sleep(1)
                        
            elif self.game_state == "BETTING":
                self.stdscr.addstr(4, 0, "Connecting to Secure Server...")
                time.sleep(1)
                self.game_state = "FLYING"
                
            elif self.game_state == "FLYING":
                # Update Multiplier
                self.multiplier += 0.01 * (1 + (self.multiplier * 0.01))
                
                # Check Crash
                if self.multiplier >= self.crash_point:
                    self.game_state = "CRASHED"
                    self.last_crash = self.crash_point
                    time.sleep(1)
                    self.reset_round()
                    continue
                
                # Draw UI
                self.stdscr.addstr(3, 0, f"Multiplier: {self.multiplier:.2f}x")
                self.draw_rocket(4, 0, self.multiplier)
                
                if self.user_cashed_out:
                    self.stdscr.addstr(6, 0, f"✅ Cashed Out! (+{self.current_bet * (self.multiplier/1.01):.2f})")
                else:
                    self.stdscr.addstr(6, 0, "⚠️ Cash out now before entropy shifts!")
                
                key = self.stdscr.getch()
                if key == ord('q') or key == ord('Q'):
                    break
                elif key == ord('c') or key == ord('C'):
                    self.cash_out()
                    
            elif self.game_state == "CRASHED":
                self.stdscr.addstr(3, 0, f"💥 CRASHED @ {self.last_crash:.2f}x")
                if not self.user_cashed_out:
                    self.stdscr.addstr(4, 0, "❌ Server Entropy Shifted. You Lost.")
                else:
                    self.stdscr.addstr(4, 0, "✅ You secured profit before shift.")
                
                time.sleep(2)
                self.reset_round()

    def reset_round(self):
        self.game_state = "IDLE"
        self.current_bet = 0
        self.multiplier = 1.00
        self.user_cashed_out = False
        if self.win_streak > 0:
            self.win_streak = max(0, self.win_streak - 1)

if __name__ == "__main__":
    curses.wrapper(RocketGame)
