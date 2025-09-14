import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from 'typeorm';

export type NoteRepeat = 'once' | 'daily' | 'weekly' | 'monthly';

@Entity('notes')
export class Note {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ length: 100 })
  name: string;

  @Column({ type: 'text' })
  description: string;

  @Column({ length: 16 })
  repeat: NoteRepeat; 

  @Column({ length: 5 })          
  time_hhmm: string;

  @Column({ type: 'date', nullable: true }) 
  one_time_date?: string | null;           

  @Column({ type: 'int', nullable: true })  
  day_of_week?: number | null;

  @Column({ type: 'int', nullable: true }) 
  day_of_month?: number | null;

  @Column({ type: 'varchar', length: 64 })
  channel_id: string;

  @Column({ type: 'varchar', length: 64 })
  user_id: string;

  @Column({ type: 'timestamptz', nullable: true })
  next_run_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_run_at?: Date | null;

  @Column({ default: true })
  is_active: boolean;

  @Column({ type: 'varchar', length: 512, nullable: true })
  image_url?: string | null;

  @CreateDateColumn()
  created_at: Date;
}
